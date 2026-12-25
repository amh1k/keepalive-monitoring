package scheduler

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/redis/go-redis/v9"

	"github.com/amh1k/keepalive-monitoring/pkg/pipeline"
)

// Ping address checks (D84, D104).
const (
	ingestEvery     = 10 * time.Second
	ingestTimeout   = 5 * time.Second
	ingestWait      = 15 * time.Second // how long Blames waits for a fresh check
	ingestStale     = 30 * time.Second // successes further apart than this have a gap between them
	ingestUnknown   = time.Hour        // the gap assumed when Redis has no last success
	ingestKeep      = 40 * 24 * time.Hour
	ingestMaxGaps   = 500
	ingestMaxBody   = 1 << 10
	ingestRedisWait = 2 * time.Second
	ingestUserAgent = "KeepaliveHealth/2"
)

// Span is a time range, both ends included.
type Span struct{ From, To time.Time }

func (s Span) overlaps(o Span) bool { return !s.From.After(o.To) && !s.To.Before(o.From) }

// String is the span as IngestGapsKey stores it.
func (s Span) String() string {
	return strconv.FormatInt(s.From.UnixMilli(), 10) + "-" + strconv.FormatInt(s.To.UnixMilli(), 10)
}

func parseSpan(v string) (Span, bool) {
	a, b, ok := strings.Cut(v, "-")
	from, err1 := strconv.ParseInt(a, 10, 64)
	to, err2 := strconv.ParseInt(b, 10, 64)
	if !ok || err1 != nil || err2 != nil || to < from {
		return Span{}, false
	}
	return Span{time.UnixMilli(from), time.UnixMilli(to)}, true
}

// IngestConfig configures an Ingest. Zero values take the defaults.
type IngestConfig struct {
	URL            string // the public health address; "" = always healthy
	OKKey, GapsKey string // default pipeline.IngestOKKey, pipeline.IngestGapsKey
	Transport      http.RoundTripper
	Now            func() time.Time
	Every, Wait    time.Duration
	Log            *slog.Logger
}

// Ingest knows when cron job pings could not reach us. A gap runs from the last successful check to
// the next one. One Ingest serves one leadership: gaps of earlier leaders come from Redis.
type Ingest struct {
	cfg    IngestConfig
	rdb    redis.UniversalClient
	client *http.Client

	mu       sync.Mutex
	loaded   bool          // Redis was read; until then every span is blamed
	checked  bool          // at least one check finished
	up       bool          // the last check succeeded
	started  time.Time     // when the last finished check started
	lastOK   time.Time     // when the last successful check started
	down     bool          // a gap has been open since lastOK
	downTo   time.Time     // when the last failed check of the open gap finished
	gaps     []Span        // closed, oldest first
	finished chan struct{} // closed and replaced when a check finishes

	saved map[string]bool // the gaps Redis holds; only Run touches it
}

// NewIngest returns an Ingest; call Run to start checking.
func NewIngest(cfg IngestConfig, rdb redis.UniversalClient) *Ingest {
	if cfg.OKKey == "" {
		cfg.OKKey = pipeline.IngestOKKey
	}
	if cfg.GapsKey == "" {
		cfg.GapsKey = pipeline.IngestGapsKey
	}
	if cfg.Transport == nil {
		// A new connection every time, as a ping has: DNS, TLS and the proxy are part of the path.
		t := http.DefaultTransport.(*http.Transport).Clone()
		t.DisableKeepAlives = true
		cfg.Transport = t
	}
	if cfg.Now == nil {
		cfg.Now = time.Now
	}
	if cfg.Every <= 0 {
		cfg.Every = ingestEvery
	}
	if cfg.Wait <= 0 {
		cfg.Wait = ingestWait
	}
	if cfg.Log == nil {
		cfg.Log = slog.New(slog.DiscardHandler)
	}
	return &Ingest{
		cfg: cfg,
		rdb: rdb,
		client: &http.Client{
			Transport:     cfg.Transport,
			Timeout:       ingestTimeout,
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		},
		finished: make(chan struct{}),
	}
}

// Up reports whether the last check succeeded; known is false before the first one.
func (g *Ingest) Up() (up, known bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.up, g.checked
}

// Run checks the ping address every 10 s until ctx is done.
func (g *Ingest) Run(ctx context.Context) {
	t := time.NewTicker(g.cfg.Every)
	defer t.Stop()
	for {
		g.check(ctx)
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
	}
}

// now is wall time: the monotonic clock stops while a machine is suspended, and that is a gap too.
func (g *Ingest) now() time.Time { return g.cfg.Now().Round(0) }

func (g *Ingest) check(ctx context.Context) {
	g.mu.Lock()
	loaded := g.loaded
	g.mu.Unlock()
	if !loaded {
		if err := g.load(ctx); err != nil && ctx.Err() == nil {
			g.cfg.Log.Warn("reading the ping address history failed, retrying", "err", err)
		}
	}
	start := g.now()
	ok := g.request(ctx)
	if ctx.Err() != nil {
		return // a request cut off by the end of leadership says nothing
	}
	g.record(start, g.now(), ok)
	if err := g.save(ctx); err != nil && ctx.Err() == nil {
		g.cfg.Log.Warn("saving the ping address history failed, retrying", "err", err)
	}
}

// request asks the health address once. It logs only the host and the status.
func (g *Ingest) request(ctx context.Context) bool {
	if g.cfg.URL == "" {
		return true
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, g.cfg.URL, nil)
	if err != nil {
		g.cfg.Log.Warn("the ping address check has an invalid URL")
		return false
	}
	req.Header.Set("User-Agent", ingestUserAgent)
	resp, err := g.client.Do(req)
	if err != nil {
		if ctx.Err() == nil {
			g.cfg.Log.Warn("ping address check failed", "host", req.URL.Host, "status", 0)
		}
		return false
	}
	defer resp.Body.Close()
	_, err = io.Copy(io.Discard, io.LimitReader(resp.Body, ingestMaxBody))
	if err != nil || resp.StatusCode != http.StatusOK {
		if ctx.Err() == nil {
			g.cfg.Log.Warn("ping address check failed", "host", req.URL.Host, "status", resp.StatusCode)
		}
		return false
	}
	return true
}

// record applies one finished check and wakes Blames.
func (g *Ingest) record(start, finish time.Time, ok bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.checked, g.up, g.started = true, ok, start
	if g.loaded {
		if ok {
			if g.down || start.Sub(g.lastOK) > ingestStale {
				g.addGap(Span{g.lastOK, finish})
			}
			g.down, g.lastOK = false, start
		} else {
			g.down, g.downTo = true, finish
		}
	}
	close(g.finished)
	g.finished = make(chan struct{})
}

func (g *Ingest) addGap(s Span) {
	if s.To.Before(s.From) { // the clock was set back
		return
	}
	g.gaps = append(g.gaps, s)
	old := s.To.Add(-ingestKeep)
	g.gaps = slices.DeleteFunc(g.gaps, func(o Span) bool { return o.To.Before(old) })
	// Over the limit the oldest two become one. That can only hold back a miss, never cause one.
	for len(g.gaps) > ingestMaxGaps {
		a, b := g.gaps[0], g.gaps[1]
		if b.From.Before(a.From) {
			a.From = b.From
		}
		if b.To.After(a.To) {
			a.To = b.To
		}
		g.gaps = slices.Replace(g.gaps, 0, 2, a)
	}
}

// Blames reports whether our own outage may explain a ping that is missing in s. It waits, at most
// 15 s, for a check that started after s.To: an outage that began just before s.To isn't known
// earlier (D104). An error counts as true.
func (g *Ingest) Blames(ctx context.Context, s Span) bool {
	t := time.NewTimer(g.cfg.Wait)
	defer t.Stop()
	for {
		g.mu.Lock()
		fresh, blamed, next := g.started.After(s.To), g.blamed(s), g.finished
		g.mu.Unlock()
		if fresh {
			return blamed
		}
		select {
		case <-next:
		case <-t.C:
			return true
		case <-ctx.Done():
			return true
		}
	}
}

func (g *Ingest) blamed(s Span) bool {
	if !g.loaded || g.down && !g.lastOK.After(s.To) {
		return true
	}
	return slices.ContainsFunc(g.gaps, s.overlaps)
}

// load reads what earlier leaders saw. The time since their last success becomes a gap when the
// next check finishes, if it is longer than 30 s.
func (g *Ingest) load(ctx context.Context) error {
	ctx, cancel := context.WithTimeout(ctx, ingestRedisWait)
	defer cancel()
	raw, err := g.rdb.Get(ctx, g.cfg.OKKey).Result()
	if err != nil && !errors.Is(err, redis.Nil) {
		return err
	}
	members, err := g.rdb.ZRevRange(ctx, g.cfg.GapsKey, 0, ingestMaxGaps).Result()
	if err != nil {
		return err
	}
	g.restore(g.now(), raw, members)
	return nil
}

// restore applies the stored last success ("" when missing) and gaps, newest first.
func (g *Ingest) restore(now time.Time, okAt string, members []string) {
	lastOK, down := now.Add(-ingestUnknown), true
	if v, err := strconv.ParseInt(okAt, 10, 64); err == nil && v > 0 {
		if t := time.UnixMilli(v); !t.After(now.Add(ingestStale)) {
			lastOK, down = t, false
		}
	}
	saved := map[string]bool{}
	var gaps []Span
	for _, m := range slices.Backward(members) {
		saved[m] = true
		s, ok := parseSpan(m)
		if !ok {
			continue // save removes it
		}
		if !down && !s.From.Before(lastOK) {
			down = true // still open when it was saved; it closes with our next success
			continue
		}
		gaps = append(gaps, s)
	}
	g.saved = saved
	g.mu.Lock()
	defer g.mu.Unlock()
	g.loaded, g.lastOK, g.down, g.downTo, g.gaps = true, lastOK, down, now, gaps
}

// save writes the last success and the changed gaps in one transaction, so a new leader never sees
// a recent success without the gap before it. An open gap is saved too, up to its last failed check.
func (g *Ingest) save(ctx context.Context) error {
	g.mu.Lock()
	if !g.loaded { // the values still in Redis are the only record of what came before us
		g.mu.Unlock()
		return nil
	}
	lastOK, up := g.lastOK, g.up
	want := make(map[string]Span, len(g.gaps)+1)
	for _, s := range g.gaps {
		want[s.String()] = s
	}
	if g.down {
		s := Span{g.lastOK, g.downTo}
		want[s.String()] = s
	}
	g.mu.Unlock()

	var add []redis.Z
	for m, s := range want {
		if !g.saved[m] {
			add = append(add, redis.Z{Score: float64(s.To.UnixMilli()), Member: m})
		}
	}
	var gone []any
	for m := range g.saved {
		if _, ok := want[m]; !ok {
			gone = append(gone, m)
		}
	}
	ctx, cancel := context.WithTimeout(ctx, ingestRedisWait)
	defer cancel()
	pipe := g.rdb.TxPipeline()
	if up {
		pipe.Set(ctx, g.cfg.OKKey, lastOK.UnixMilli(), 0)
	}
	if len(gone) > 0 {
		pipe.ZRem(ctx, g.cfg.GapsKey, gone...)
	}
	if len(add) > 0 {
		pipe.ZAdd(ctx, g.cfg.GapsKey, add...)
		// Two leaders can overlap for a moment and both add: keep the set bounded whatever happens.
		pipe.ZRemRangeByRank(ctx, g.cfg.GapsKey, 0, -(ingestMaxGaps + 2))
		pipe.Expire(ctx, g.cfg.GapsKey, ingestKeep)
	}
	card := pipe.ZCard(ctx, g.cfg.GapsKey)
	if _, err := pipe.Exec(ctx); err != nil {
		return err
	}
	g.saved = make(map[string]bool, len(want))
	if card.Val() >= int64(len(want)) { // fewer: Redis lost some, so the next save adds them all again
		for m := range want {
			g.saved[m] = true
		}
	}
	return nil
}

// ValidIngestURL reports whether u can be checked: empty, or an absolute http(s) URL.
func ValidIngestURL(u string) bool {
	if u == "" {
		return true
	}
	p, err := url.Parse(u)
	return err == nil && (p.Scheme == "http" || p.Scheme == "https") && p.Host != ""
}
