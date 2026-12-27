package evaluator

import (
	"cmp"
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/redis/go-redis/v9"
)

// Stream is what Service needs from Redis; *Consumer implements it, and tests can fake it.
type Stream interface {
	EnsureGroup(ctx context.Context) error                                                // XGROUP CREATE <stream> <group> 0 MKSTREAM; BUSYGROUP is fine (D3)
	ClaimAll(ctx context.Context) ([]redis.XMessage, error)                               // XAUTOCLAIM min-idle 0 from 0-0 until the cursor is 0-0; sorted by ID
	OthersPending(ctx context.Context) (bool, error)                                      // XPENDING summary: another consumer holds entries (D2)
	Read(ctx context.Context, count int64, block time.Duration) ([]redis.XMessage, error) // XREADGROUP … >
	OwnPending(ctx context.Context, count int64) ([]redis.XMessage, error)                // XPENDING (us) + XRANGE: delivered to us, not acked; trimmed ones are acked
	DeliveryCounts(ctx context.Context, ids []string) (map[string]int64, error)
	Ack(ctx context.Context, ids []string) error
	Trim(ctx context.Context) error                                        // XTRIM MINID ~ (smallest pending ID, else last acked + 1)
	DeadLetter(ctx context.Context, m redis.XMessage, reason string) error // XADD <dead> * d tp id err, then XACK
	ForgetIdleConsumers(ctx context.Context) error                         // XGROUP DELCONSUMER for others with no pending entries
}

// Consumer is the evaluator's member of the consumer group.
type Consumer struct {
	RDB                       redis.UniversalClient
	Stream, Group, Name, Dead string
}

// StreamClient connects a Consumer to Redis without go-redis' own retries. A read that fails after
// Redis delivered leaves its entries pending; if the client retried it and that succeeded, the leader
// would not know to finish them (OwnPending). The leader retries the consumer's calls itself.
func StreamClient(opts *redis.Options) *redis.Client {
	o := *opts
	o.MaxRetries = -1
	return redis.NewClient(&o)
}

// ConsumerName returns "<hostname>-<8 hex>".
func ConsumerName() string {
	host, err := os.Hostname()
	if err != nil || host == "" {
		host = "evaluator"
	}
	var b [4]byte
	_, _ = rand.Read(b[:])
	return host + "-" + hex.EncodeToString(b[:])
}

var _ Stream = (*Consumer)(nil)

func (c *Consumer) EnsureGroup(ctx context.Context) error {
	err := c.RDB.XGroupCreateMkStream(ctx, c.Stream, c.Group, "0").Err()
	if err == nil || strings.HasPrefix(err.Error(), "BUSYGROUP") {
		return nil
	}
	// A Redis at its memory limit answers OOM even when the group exists. Reading and trimming the stream still
	// work then, and trimming is what frees the memory, so an evaluator must be able to start.
	if groups, infoErr := c.RDB.XInfoGroups(ctx, c.Stream).Result(); infoErr == nil {
		for _, g := range groups {
			if g.Name == c.Group {
				return nil
			}
		}
	}
	return fmt.Errorf("create group: %w", err)
}

func (c *Consumer) ClaimAll(ctx context.Context) ([]redis.XMessage, error) {
	var out []redis.XMessage
	start := "0-0"
	for {
		msgs, next, err := c.RDB.XAutoClaim(ctx, &redis.XAutoClaimArgs{
			Stream: c.Stream, Group: c.Group, Consumer: c.Name, MinIdle: 0, Start: start, Count: 500,
		}).Result()
		if err != nil {
			return nil, fmt.Errorf("claim: %w", err)
		}
		out = append(out, msgs...)
		if next == "0-0" || next == "" {
			break
		}
		start = next
	}
	SortByID(out)
	return out, nil
}

func (c *Consumer) OthersPending(ctx context.Context) (bool, error) {
	p, err := c.RDB.XPending(ctx, c.Stream, c.Group).Result()
	if err != nil {
		return false, fmt.Errorf("pending: %w", err)
	}
	for name, n := range p.Consumers {
		if name != c.Name && n > 0 {
			return true, nil
		}
	}
	return false, nil
}

func (c *Consumer) Read(ctx context.Context, count int64, block time.Duration) ([]redis.XMessage, error) {
	res, err := c.RDB.XReadGroup(ctx, &redis.XReadGroupArgs{
		Group: c.Group, Consumer: c.Name, Streams: []string{c.Stream, ">"}, Count: count, Block: block,
	}).Result()
	if errors.Is(err, redis.Nil) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("read: %w", err)
	}
	var out []redis.XMessage
	for _, s := range res {
		out = append(out, s.Messages...)
	}
	return out, nil
}

// OwnPending returns up to count entries already delivered to this consumer but not acked, oldest
// first. A blocking read whose reply is lost (the connection drops after Redis delivered) leaves
// entries there that ">" never returns again. It reads them with XPENDING + XRANGE, not
// XREADGROUP … 0, so a link that keeps failing does not raise their delivery counts towards the
// dead letter. Entries trimmed from the stream meanwhile are acked, as there is nothing to process.
func (c *Consumer) OwnPending(ctx context.Context, count int64) ([]redis.XMessage, error) {
	p, err := c.RDB.XPendingExt(ctx, &redis.XPendingExtArgs{
		Stream: c.Stream, Group: c.Group, Start: "-", End: "+", Count: count, Consumer: c.Name,
	}).Result()
	if err != nil {
		return nil, fmt.Errorf("own pending: %w", err)
	}
	if len(p) == 0 {
		return nil, nil
	}
	pipe := c.RDB.Pipeline()
	cmds := make([]*redis.XMessageSliceCmd, len(p))
	for i, e := range p {
		cmds[i] = pipe.XRange(ctx, c.Stream, e.ID, e.ID)
	}
	if _, err := pipe.Exec(ctx); err != nil {
		return nil, fmt.Errorf("own pending: %w", err)
	}
	var out []redis.XMessage
	var gone []string
	for i, cmd := range cmds {
		if ms := cmd.Val(); len(ms) == 1 {
			out = append(out, ms[0])
		} else {
			gone = append(gone, p[i].ID)
		}
	}
	if err := c.Ack(ctx, gone); err != nil {
		return nil, err
	}
	return out, nil
}

func (c *Consumer) DeliveryCounts(ctx context.Context, ids []string) (map[string]int64, error) {
	out := make(map[string]int64, len(ids))
	for _, id := range ids {
		p, err := c.RDB.XPendingExt(ctx, &redis.XPendingExtArgs{Stream: c.Stream, Group: c.Group, Start: id, End: id, Count: 1}).Result()
		if err != nil {
			return nil, fmt.Errorf("delivery count: %w", err)
		}
		if len(p) == 1 {
			out[id] = p[0].RetryCount
		}
	}
	return out, nil
}

func (c *Consumer) Ack(ctx context.Context, ids []string) error {
	if len(ids) == 0 {
		return nil
	}
	if err := c.RDB.XAck(ctx, c.Stream, c.Group, ids...).Err(); err != nil {
		return fmt.Errorf("ack: %w", err)
	}
	return nil
}

func (c *Consumer) Trim(ctx context.Context) error {
	p, err := c.RDB.XPending(ctx, c.Stream, c.Group).Result()
	if err != nil {
		return fmt.Errorf("trim: %w", err)
	}
	minID := p.Lower
	if p.Count == 0 {
		groups, err := c.RDB.XInfoGroups(ctx, c.Stream).Result()
		if err != nil {
			return fmt.Errorf("trim: %w", err)
		}
		i := slices.IndexFunc(groups, func(g redis.XInfoGroup) bool { return g.Name == c.Group })
		if i < 0 {
			return fmt.Errorf("trim: group %s not found", c.Group)
		}
		ms, seq, ok := parseID(groups[i].LastDeliveredID)
		if !ok || (ms == 0 && seq == 0) {
			return nil
		}
		minID = fmt.Sprintf("%d-%d", ms, seq+1)
	}
	if err := c.RDB.XTrimMinIDApprox(ctx, c.Stream, minID, 0).Err(); err != nil {
		return fmt.Errorf("trim: %w", err)
	}
	return nil
}

func (c *Consumer) DeadLetter(ctx context.Context, m redis.XMessage, reason string) error {
	d, _ := m.Values["d"].(string)
	tp, _ := m.Values["tp"].(string)
	if err := c.RDB.XAdd(ctx, &redis.XAddArgs{
		Stream: c.Dead, Values: []any{"d", d, "tp", tp, "id", m.ID, "err", reason},
	}).Err(); err != nil {
		return fmt.Errorf("dead letter: %w", err)
	}
	return c.Ack(ctx, []string{m.ID})
}

func (c *Consumer) ForgetIdleConsumers(ctx context.Context) error {
	cs, err := c.RDB.XInfoConsumers(ctx, c.Stream, c.Group).Result()
	if err != nil {
		return fmt.Errorf("consumers: %w", err)
	}
	for _, x := range cs {
		if x.Name == c.Name || x.Pending > 0 {
			continue
		}
		if err := c.RDB.XGroupDelConsumer(ctx, c.Stream, c.Group, x.Name).Err(); err != nil {
			return fmt.Errorf("forget consumer %s: %w", x.Name, err)
		}
	}
	return nil
}

// parseID splits a stream ID "<ms>-<seq>".
func parseID(id string) (ms, seq uint64, ok bool) {
	a, b, found := strings.Cut(id, "-")
	if !found {
		return 0, 0, false
	}
	ms, err1 := strconv.ParseUint(a, 10, 64)
	seq, err2 := strconv.ParseUint(b, 10, 64)
	return ms, seq, err1 == nil && err2 == nil
}

// compareIDs orders stream IDs numerically.
func compareIDs(x, y string) int {
	xm, xs, _ := parseID(x)
	ym, ys, _ := parseID(y)
	return cmp.Or(cmp.Compare(xm, ym), cmp.Compare(xs, ys))
}

// SortByID sorts messages in stream order.
func SortByID(msgs []redis.XMessage) {
	slices.SortFunc(msgs, func(a, b redis.XMessage) int { return compareIDs(a.ID, b.ID) })
}
