// Package chaos is the demo target (docs/PRODUCT_SPEC.md section 6.9, M4 D56): a per-session
// endpoint whose behaviour the API sets in Redis and the break-it panel changes.
package chaos

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/redis/go-redis/v9"

	"github.com/amh1k/keepalive-monitoring/pkg/pipeline"
)

// Kind is a mode's name.
type Kind string

// The modes. Their text form is the chaos_truth.mode CHECK grammar.
const (
	Healthy    Kind = "healthy"
	DownAll    Kind = "down_all"
	DownRegion Kind = "down_region"
	Slow       Kind = "slow"
	Flaky      Kind = "flaky"
	Sleepy     Kind = "sleepy"
	TLSExpired Kind = "tls_expired"
)

// Mode is a parsed mode.
type Mode struct {
	Kind    Kind
	Region  string // down_region
	DelayMs int    // slow, 1–10000
	Pct     int    // flaky, 0–100
}

var regionRE = regexp.MustCompile(`^[a-z]{3}$`)

// ParseMode reads the chaos_truth grammar with the bounds above; "" is Healthy.
func ParseMode(s string) (Mode, error) {
	name, arg, hasArg := strings.Cut(s, ":")
	bad := fmt.Errorf("chaos: invalid mode %q", s)
	num := func(lo, hi int) (int, error) {
		if !hasArg || arg == "" || len(arg) > 5 {
			return 0, bad
		}
		n, err := strconv.Atoi(arg)
		if err != nil || n < lo || n > hi || strconv.Itoa(n) != arg {
			return 0, bad
		}
		return n, nil
	}
	switch Kind(name) {
	case "", Healthy, DownAll, Sleepy, TLSExpired:
		if hasArg {
			return Mode{}, bad
		}
		if name == "" {
			return Mode{Kind: Healthy}, nil
		}
		return Mode{Kind: Kind(name)}, nil
	case DownRegion:
		if !hasArg || !regionRE.MatchString(arg) {
			return Mode{}, bad
		}
		return Mode{Kind: DownRegion, Region: arg}, nil
	case Slow:
		n, err := num(1, 10000)
		return Mode{Kind: Slow, DelayMs: n}, err
	case Flaky:
		n, err := num(0, 100)
		return Mode{Kind: Flaky, Pct: n}, err
	}
	return Mode{}, bad
}

func (m Mode) String() string {
	switch m.Kind {
	case DownRegion:
		return "down_region:" + m.Region
	case Slow:
		return "slow:" + strconv.Itoa(m.DelayMs)
	case Flaky:
		return "flaky:" + strconv.Itoa(m.Pct)
	case "":
		return string(Healthy)
	}
	return string(m.Kind)
}

// ModeSource returns a session's current mode.
type ModeSource interface {
	Mode(ctx context.Context, sessionID string) (Mode, error)
}

type redisModes struct {
	rdb     redis.UniversalClient
	timeout time.Duration
}

// RedisModes reads pipeline.ChaosKey(id) on every call, with no cache: the first fast-lane round
// after a click must see the new mode. A missing key is Healthy.
func RedisModes(rdb redis.UniversalClient, timeout time.Duration) ModeSource {
	return redisModes{rdb: rdb, timeout: timeout}
}

func (r redisModes) Mode(ctx context.Context, sessionID string) (Mode, error) {
	ctx, cancel := context.WithTimeout(ctx, r.timeout)
	defer cancel()
	v, err := r.rdb.Get(ctx, pipeline.ChaosKey(sessionID)).Result()
	if errors.Is(err, redis.Nil) {
		return Mode{Kind: Healthy}, nil
	}
	if err != nil {
		return Mode{}, err
	}
	return ParseMode(v)
}
