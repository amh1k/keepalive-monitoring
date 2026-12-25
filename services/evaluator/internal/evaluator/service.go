package evaluator

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5/pgconn"
	"github.com/redis/go-redis/v9"

	"github.com/amh1k/keepalive-monitoring/pkg/kapb"
	"github.com/amh1k/keepalive-monitoring/pkg/pipeline"
)

// Config tunes the Service. Zero values take the defaults.
type Config struct {
	BatchSize     int64         // XREADGROUP COUNT, default 500
	Block         time.Duration // XREADGROUP BLOCK, default 1 s
	Refresh       time.Duration // full monitor config reload, default 5 min
	AccuracyEvery time.Duration // how often demo runs are measured, default 1 min
	MaxDeliveries int64         // an entry delivered more often goes to the dead letter, default 5
	Events        string        // monitor events channel, default pipeline.MonitorEvents
	Detection     DetectionMode // default off
	ModelsEvery   time.Duration // how often changed latency models are saved, default 1 min
	Stopping      func() bool   // whether the process is stopping, not just losing the lead; nil = no
	Metrics       *Metrics      // nil = no metrics
	Now           func() time.Time
}

const (
	commitAttempts = 3 // D18: failed attempts of a whole batch before one transaction per entry
	backoffMin     = 100 * time.Millisecond
	backoffMax     = 5 * time.Second

	loadTimeout = 5 * time.Second // for loading the models
	saveTimeout = time.Second     // the save every minute: verdicts wait for it
	stopTimeout = 2 * time.Second // the last save; the next leader waits for it
	saveBatch   = 200             // monitors saved by one statement
)

// Service is the evaluator leader's work: read the stream strictly in order, commit each batch,
// then acknowledge it and publish live updates (spec 6.6, D1).
type Service struct {
	cfg    Config
	store  *Store
	stream Stream
	rdb    redis.UniversalClient
	log    *slog.Logger

	mu      sync.Mutex
	configs map[string]MonitorConfig

	// Owned by the Lead goroutine.
	asm    *Assembler
	states map[string]MonitorState
	warned warnedCerts
	// Latency models by monitor; nil while they aren't loaded or detection is off. No other
	// goroutine may touch them (D106).
	latency   map[string]*latencyState
	modelsDue time.Time
}

// NewService returns a Service; call Lead while holding the evaluator lock.
func NewService(cfg Config, store *Store, stream Stream, rdb redis.UniversalClient, log *slog.Logger) *Service {
	if cfg.BatchSize <= 0 {
		cfg.BatchSize = 500
	}
	if cfg.Block <= 0 {
		cfg.Block = time.Second
	}
	if cfg.Refresh <= 0 {
		cfg.Refresh = 5 * time.Minute
	}
	if cfg.AccuracyEvery <= 0 {
		cfg.AccuracyEvery = time.Minute
	}
	if cfg.Detection == "" {
		cfg.Detection = DetectionOff
	}
	if cfg.ModelsEvery <= 0 {
		cfg.ModelsEvery = time.Minute
	}
	if cfg.MaxDeliveries <= 0 {
		cfg.MaxDeliveries = 5
	}
	if cfg.Events == "" {
		cfg.Events = pipeline.MonitorEvents
	}
	if log == nil {
		log = slog.Default()
	}
	if cfg.Now == nil {
		cfg.Now = time.Now
	}
	return &Service{cfg: cfg, store: store, stream: stream, rdb: rdb, log: log,
		configs: map[string]MonitorConfig{}, asm: NewAssembler(), states: map[string]MonitorState{}, warned: warnedCerts{}}
}

type backoff struct{ d time.Duration }

// wait sleeps for the next backoff step; false when ctx is done.
func (b *backoff) wait(ctx context.Context) bool {
	b.d = min(max(2*b.d, backoffMin), backoffMax)
	t := time.NewTimer(b.d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-t.C:
		return true
	}
}

// retry calls f until it succeeds or ctx is done (D21: Redis failures never end the leader).
func retry[T any](ctx context.Context, log *slog.Logger, what string, f func(context.Context) (T, error)) (T, bool) {
	var bo backoff
	for {
		v, err := f(ctx)
		if err == nil {
			return v, true
		}
		if ctx.Err() != nil {
			return v, false
		}
		log.Warn(what+" failed, retrying", "err", err)
		if !bo.wait(ctx) {
			return v, false
		}
	}
}

// Lead runs until ctx is done.
func (s *Service) Lead(ctx context.Context) {
	s.log.Info("evaluator leading", "detection", string(s.cfg.Detection))
	defer s.log.Info("evaluator stepped down")
	if _, ok := retry(ctx, s.log, "create group", func(ctx context.Context) (struct{}, error) {
		return struct{}{}, s.stream.EnsureGroup(ctx)
	}); !ok {
		return
	}
	if !s.rebuild(ctx, 0) {
		return
	}
	defer s.endModels()
	s.latency, s.modelsDue = nil, time.Time{}
	s.tickModels(ctx)
	var wg sync.WaitGroup
	defer wg.Wait()
	wg.Go(func() { s.watchEvents(ctx) })
	wg.Go(func() { s.refreshLoop(ctx) })
	wg.Go(func() { s.accuracyLoop(ctx) })

	// Finish the previous leader's work first, however recently it was read.
	claimed, ok := retry(ctx, s.log, "claim", s.stream.ClaimAll)
	if !ok {
		return
	}
	s.process(ctx, s.dropCrashLoopers(ctx, claimed))
	if err := s.stream.ForgetIdleConsumers(ctx); err != nil && ctx.Err() == nil {
		s.log.Warn("forget idle consumers", "err", err)
	}

	var bo backoff
	recheck := false
	for ctx.Err() == nil {
		if recheck {
			// A failed read may have been delivered with its reply lost: finish those entries
			// before reading new ones, or they would stay pending until the next takeover.
			if !s.drainOwnPending(ctx) {
				return
			}
			recheck = false
		}
		s.tickModels(ctx)
		msgs, err := s.stream.Read(ctx, s.cfg.BatchSize, s.cfg.Block)
		if err != nil {
			if ctx.Err() != nil {
				return
			}
			recheck = true
			s.log.Warn("read failed, retrying", "err", err)
			if strings.Contains(err.Error(), "NOGROUP") {
				_ = s.stream.EnsureGroup(ctx)
			}
			bo.wait(ctx)
			continue
		}
		bo = backoff{}
		// D2: entries another consumer still holds (a leader that just stepped down) are older
		// than what we read; process them first, in stream order.
		others, ok := retry(ctx, s.log, "pending", s.stream.OthersPending)
		if !ok {
			return
		}
		if others {
			claimed, ok := retry(ctx, s.log, "claim", s.stream.ClaimAll)
			if !ok {
				return
			}
			msgs = mergeByID(s.dropCrashLoopers(ctx, claimed), msgs)
		}
		s.process(ctx, msgs)
	}
}

// drainOwnPending processes this consumer's delivered but unacked entries until none are left;
// false when ctx is done. As in the read loop (D2), entries another consumer still holds are
// older than ours, so when there are any, every pending entry is claimed and processed in
// stream order instead.
func (s *Service) drainOwnPending(ctx context.Context) bool {
	for {
		others, ok := retry(ctx, s.log, "pending", s.stream.OthersPending)
		if !ok {
			return false
		}
		var msgs []redis.XMessage
		if others {
			msgs, ok = retry(ctx, s.log, "claim", s.stream.ClaimAll)
		} else {
			msgs, ok = retry(ctx, s.log, "own pending", func(ctx context.Context) ([]redis.XMessage, error) {
				return s.stream.OwnPending(ctx, s.cfg.BatchSize)
			})
		}
		if !ok {
			return false
		}
		if len(msgs) == 0 {
			return true
		}
		s.process(ctx, s.dropCrashLoopers(ctx, msgs))
		if ctx.Err() != nil {
			return false
		}
	}
}

func mergeByID(a, b []redis.XMessage) []redis.XMessage {
	seen := map[string]bool{}
	var out []redis.XMessage
	for _, m := range append(slices.Clone(a), b...) {
		if !seen[m.ID] {
			seen[m.ID] = true
			out = append(out, m)
		}
	}
	SortByID(out)
	return out
}

// dropCrashLoopers dead-letters entries delivered more than MaxDeliveries times (D18).
func (s *Service) dropCrashLoopers(ctx context.Context, msgs []redis.XMessage) []redis.XMessage {
	if len(msgs) == 0 {
		return nil
	}
	ids := make([]string, len(msgs))
	for i, m := range msgs {
		ids[i] = m.ID
	}
	counts, ok := retry(ctx, s.log, "delivery counts", func(ctx context.Context) (map[string]int64, error) {
		return s.stream.DeliveryCounts(ctx, ids)
	})
	if !ok {
		return nil
	}
	var keep []redis.XMessage
	for _, m := range msgs {
		if n := counts[m.ID]; n > s.cfg.MaxDeliveries {
			s.deadLetter(ctx, m, "delivered "+itoa(n)+" times")
			continue
		}
		keep = append(keep, m)
	}
	return keep
}

func itoa(n int64) string { return strconv.FormatInt(n, 10) }

func (s *Service) deadLetter(ctx context.Context, m redis.XMessage, reason string) {
	s.log.Error("entry dead-lettered", "id", m.ID, "reason", reason)
	if _, ok := retry(ctx, s.log, "dead letter", func(ctx context.Context) (struct{}, error) {
		return struct{}{}, s.stream.DeadLetter(ctx, m, reason)
	}); ok {
		s.cfg.Metrics.DeadLettered()
	}
}

// rebuild reloads configs, states and open rounds from Postgres and sets the watermark. It retries
// until it succeeds; false when ctx is done.
func (s *Service) rebuild(ctx context.Context, watermark int64) bool {
	var bo backoff
	for {
		err := s.load(ctx, watermark)
		if err == nil {
			return true
		}
		if ctx.Err() != nil {
			return false
		}
		s.log.Warn("rebuild failed, retrying", "err", err)
		if !bo.wait(ctx) {
			return false
		}
	}
}

func (s *Service) load(ctx context.Context, watermark int64) error {
	configs, err := s.store.LoadMonitors(ctx)
	if err != nil {
		return err
	}
	states, err := s.store.LoadStates(ctx)
	if err != nil {
		return err
	}
	rounds, err := s.store.LoadOpenRounds(ctx)
	if err != nil {
		return err
	}
	s.mu.Lock()
	s.configs = configs
	s.mu.Unlock()
	s.states = states
	s.asm = NewAssembler()
	for _, r := range rounds {
		s.asm.Restore(r)
	}
	s.asm.Advance(watermark)
	return nil
}

func (s *Service) monitorConfig(id string) (MonitorConfig, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	c, ok := s.configs[id]
	return c, ok
}

func (s *Service) reloadMonitor(ctx context.Context, id string) {
	if !isUUID(id) {
		return
	}
	c, ok, err := s.store.LoadMonitor(ctx, id)
	if err != nil {
		if ctx.Err() == nil {
			s.log.Warn("reload monitor", "monitor_id", id, "err", err)
		}
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if ok {
		s.configs[id] = c
	} else {
		delete(s.configs, id)
	}
}

func (s *Service) watchEvents(ctx context.Context) {
	sub := s.rdb.Subscribe(ctx, s.cfg.Events)
	defer sub.Close()
	ch := sub.Channel()
	for {
		select {
		case <-ctx.Done():
			return
		case m, ok := <-ch:
			if !ok {
				return
			}
			var ev kapb.MonitorEvent
			if err := kapb.UnmarshalJSON([]byte(m.Payload), &ev); err != nil {
				s.log.Warn("bad monitor event", "err", err)
				continue
			}
			s.reloadMonitor(ctx, ev.GetMonitorId())
		}
	}
}

func (s *Service) refreshLoop(ctx context.Context) {
	t := time.NewTicker(s.cfg.Refresh)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			configs, err := s.store.LoadMonitors(ctx)
			if err != nil {
				if ctx.Err() == nil {
					s.log.Warn("refresh monitors", "err", err)
				}
				continue
			}
			s.mu.Lock()
			s.configs = configs
			s.mu.Unlock()
		}
	}
}

// item is a decoded stream entry.
type item struct {
	msg   redis.XMessage
	entry Entry
}

func isUUID(s string) bool {
	if len(s) != 36 {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		switch i {
		case 8, 13, 18, 23:
			if c != '-' {
				return false
			}
		default:
			if !(c >= '0' && c <= '9' || c >= 'a' && c <= 'f' || c >= 'A' && c <= 'F') {
				return false
			}
		}
	}
	return true
}

func validCode(s string) bool {
	return s != "" && len(s) <= 32 && utf8.ValidString(s) && !strings.ContainsRune(s, 0)
}

// decode turns a stream message into an Entry; an error means the entry can never be processed.
func decode(m redis.XMessage) (Entry, error) {
	pb, tp, err := pipeline.Decode(m.Values)
	if err != nil {
		return Entry{}, err
	}
	e, err := FromStream(m.ID, pb, tp)
	if err != nil {
		return Entry{}, err
	}
	if e.Source == kapb.ResultEntry_SOURCE_WATERMARK {
		return e, nil
	}
	if !isUUID(e.Result.GetMonitorId()) {
		return Entry{}, errors.New("monitor_id is not a UUID")
	}
	for _, r := range e.ExpectedRegions {
		if !validCode(r) {
			return Entry{}, errors.New("invalid region code")
		}
	}
	e.Result.MonitorId = strings.ToLower(e.Result.GetMonitorId())
	normalize(e.Result)
	return e, nil
}

// isConnErr reports whether err means Postgres is unreachable: those are retried forever (D18).
func isConnErr(err error) bool {
	if pgErr, ok := errors.AsType[*pgconn.PgError](err); ok {
		return strings.HasPrefix(pgErr.Code, "08") || strings.HasPrefix(pgErr.Code, "57P") || pgErr.Code == "53300"
	}
	if _, ok := errors.AsType[*pgconn.ConnectError](err); ok {
		return true
	}
	if _, ok := errors.AsType[net.Error](err); ok {
		return true
	}
	if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) || errors.Is(err, net.ErrClosed) || pgconn.Timeout(err) {
		return true
	}
	msg := err.Error()
	return strings.Contains(msg, "conn closed") || strings.Contains(msg, "connection")
}

// process handles one batch strictly in order: it returns once every entry is committed and
// acknowledged or dead-lettered, or when ctx is done. It never reads further meanwhile (D1).
func (s *Service) process(ctx context.Context, msgs []redis.XMessage) {
	var items []item
	for _, m := range msgs {
		e, err := decode(m)
		if err != nil {
			s.deadLetter(ctx, m, err.Error())
			continue
		}
		items = append(items, item{m, e})
	}
	if len(items) == 0 {
		return
	}
	saved := s.asm.Watermark()
	var bo backoff
	failures := 0
	for {
		b, c, err := s.attempt(ctx, items)
		if err == nil {
			s.afterCommit(ctx, items, b, c)
			return
		}
		if ctx.Err() != nil {
			return
		}
		s.log.Warn("batch failed", "err", err, "entries", len(items))
		if !s.rebuild(ctx, saved) {
			return
		}
		if !isConnErr(err) {
			failures++
			if failures >= commitAttempts {
				s.oneByOne(ctx, items)
				return
			}
		}
		if !bo.wait(ctx) {
			return
		}
	}
}

// oneByOne commits each entry in its own transaction; entries that still fail go to the dead letter.
func (s *Service) oneByOne(ctx context.Context, items []item) {
	for _, it := range items {
		saved := s.asm.Watermark()
		var bo backoff
		for {
			b, c, err := s.attempt(ctx, []item{it})
			if err == nil {
				s.afterCommit(ctx, []item{it}, b, c)
				break
			}
			if ctx.Err() != nil || !s.rebuild(ctx, saved) {
				return
			}
			if !isConnErr(err) {
				s.deadLetter(ctx, it.msg, err.Error())
				break
			}
			if !bo.wait(ctx) {
				return
			}
		}
	}
}

// config returns a monitor's config, loading it when it isn't cached (a monitor created since the
// last refresh whose event was missed).
func (s *Service) config(ctx context.Context, id string, missing map[string]bool) (MonitorConfig, bool, error) {
	if c, ok := s.monitorConfig(id); ok {
		return c, true, nil
	}
	if missing[id] {
		return MonitorConfig{}, false, nil
	}
	c, ok, err := s.store.LoadMonitor(ctx, id)
	if err != nil {
		return c, false, err
	}
	if !ok {
		missing[id] = true
		return c, false, nil
	}
	s.mu.Lock()
	s.configs[id] = c
	s.mu.Unlock()
	return c, true, nil
}

func keyOf(e Entry) RoundKey { return RoundKey{e.Result.GetMonitorId(), e.Result.GetScheduledAtMs()} }

// attempt assembles the batch in memory and commits it. On error the in-memory state is stale and
// the caller rebuilds it.
func (s *Service) attempt(ctx context.Context, items []item) (*Batch, Committed, error) {
	var keys []RoundKey
	asked := map[RoundKey]bool{}
	for _, it := range items {
		if it.entry.Source == kapb.ResultEntry_SOURCE_WATERMARK {
			continue
		}
		if k := keyOf(it.entry); !asked[k] && !s.asm.Open(k) {
			asked[k] = true
			keys = append(keys, k)
		}
	}
	closed, err := s.store.ClosedRounds(ctx, keys) // D7
	if err != nil {
		return nil, Committed{}, err
	}
	b := &Batch{Now: s.cfg.Now(), Warned: s.warned}
	for _, it := range items {
		e := it.entry
		if e.Source == kapb.ResultEntry_SOURCE_WATERMARK {
			s.asm.Advance(e.WatermarkMs)
			continue
		}
		if closed[keyOf(e)] {
			b.Results = append(b.Results, StoredResult{Entry: e, Late: e.ReceivedAtMs > e.DeadlineMs})
			continue
		}
		ad := s.asm.Add(e)
		b.Results = append(b.Results, StoredResult{Entry: e, Late: ad.Late})
		if ad.New {
			b.NewRounds = append(b.NewRounds, ad.Round)
		}
	}
	missing := map[string]bool{}
	for _, r := range s.asm.TakeReady() {
		mon := r.Key.MonitorID
		cfg, known, err := s.config(ctx, mon, missing)
		if err != nil {
			return nil, Committed{}, err
		}
		a := Applied{Round: r, Config: cfg, Known: known}
		if known {
			st, ok := s.states[mon]
			if !ok {
				st = MonitorState{Verdict: Unknown, VerdictSince: time.UnixMilli(r.Key.ScheduledAtMs)}
			}
			a.State, a.From = st, st.Verdict
			if next, eff, applied := Apply(st, cfg, r); applied {
				s.states[mon] = next
				a.State, a.Effect = next, eff
			}
		}
		b.Applied = append(b.Applied, a)
	}
	if s.latency != nil {
		b.Detection = newDetection(s.cfg.Detection, b.Results, s.latency, s.monitorConfig)
	}
	if b.empty() {
		return b, Committed{}, nil
	}
	c, err := s.store.Commit(ctx, b)
	if err == nil && b.Detection != nil {
		b.Detection.keep(s.latency)
	}
	return b, c, err
}

// logDetection writes one line per candidate and per confirmed slowdown: what background mode is for.
func (s *Service) logDetection(d *detection) {
	if d == nil {
		return
	}
	s.cfg.Metrics.Detected(d)
	line := func(msg, mon string, c Candidate, more ...any) {
		s.log.Info(msg, append([]any{"monitor_id", mon, "region", c.Region, "since_ms", c.ChangepointMs,
			"detected_ms", c.DetectedMs, "before_ms", c.BeforeMs, "after_ms", c.AfterMs, "run", c.Run}, more...)...)
	}
	for _, c := range d.found {
		line("slowdown candidate", c.MonitorID, c.Candidate, "same_hour_ok", c.Kept)
	}
	for _, c := range d.confirmed {
		line("slowdown confirmed", c.MonitorID, c.Candidate, "cities", c.Cities)
	}
}

// tickModels runs between two batches. Once a minute it forgets the models nobody needs and saves the
// changed ones. While they aren't loaded it tries that instead, and until it works nothing is observed:
// new models would overwrite the saved ones.
func (s *Service) tickModels(ctx context.Context) {
	if s.cfg.Detection == DetectionOff || time.Now().Before(s.modelsDue) {
		return
	}
	if s.latency == nil {
		s.loadModels(ctx)
	} else {
		s.dropModels()
		s.saveModels(ctx, saveTimeout)
	}
	s.countModels()
	s.modelsDue = time.Now().Add(s.cfg.ModelsEvery)
}

func (s *Service) loadModels(ctx context.Context) {
	ctx, cancel := context.WithTimeout(ctx, loadTimeout)
	defer cancel()
	saved, err := s.store.LoadModels(ctx)
	if err != nil {
		s.log.Warn("load latency models, trying again later", "err", err)
		return
	}
	s.latency = make(map[string]*latencyState, len(saved))
	for id, ms := range saved {
		s.latency[id] = &latencyState{models: ms, cold: coldWatch{}}
	}
}

// dropModels forgets monitors that were deleted or paused, or whose type has no latency. One that is
// resumed starts to learn again.
func (s *Service) dropModels() {
	for id := range s.latency {
		if cfg, ok := s.monitorConfig(id); !ok || !cfg.watchesLatency() {
			delete(s.latency, id)
		}
	}
}

// saveModels writes the changed models. What doesn't fit in the timeout stays marked as changed and goes
// first the next time.
func (s *Service) saveModels(ctx context.Context, timeout time.Duration) {
	rows, err := encodeChanged(s.latency)
	if err != nil {
		s.log.Warn("encode latency models", "err", err)
	}
	if len(rows.ids) == 0 {
		return
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	saved, err := saveInBatches(ctx, rows, s.store.SaveModels)
	now := time.Now()
	for _, id := range saved {
		s.latency[id].changed, s.latency[id].savedAt = false, now
	}
	if err != nil {
		s.log.Warn("save latency models, trying again later", "err", err, "monitors", len(rows.ids)-len(saved))
	}
}

// saveInBatches saves rows in several statements, so that a slow database still makes progress, and
// returns the monitors that were saved. A failed batch doesn't stop the ones after it; the end of ctx does.
func saveInBatches(ctx context.Context, rows modelRows, save func(context.Context, modelRows) error) (saved []string, err error) {
	for from := 0; from < len(rows.ids) && ctx.Err() == nil; from += saveBatch {
		to := min(from+saveBatch, len(rows.ids))
		if e := save(ctx, modelRows{rows.ids[from:to], rows.ewma[from:to], rows.cusum[from:to]}); e != nil {
			err = errors.Join(err, e)
			continue
		}
		saved = append(saved, rows.ids[from:to]...)
	}
	if err == nil && len(saved) < len(rows.ids) {
		err = ctx.Err()
	}
	return saved, err
}

// encodeChanged returns the changed models as rows, the ones saved longest ago first. One that can't be
// encoded is left out and named in the error.
func encodeChanged(states map[string]*latencyState) (rows modelRows, err error) {
	var ids []string
	for id, st := range states {
		if st.changed {
			ids = append(ids, id)
		}
	}
	slices.SortFunc(ids, func(x, y string) int { return states[x].savedAt.Compare(states[y].savedAt) })
	for _, id := range ids {
		st := states[id]
		ewma, cusum, encErr := encodeModels(st.models)
		if encErr != nil {
			err = errors.Join(err, fmt.Errorf("monitor %s: %w", id, encErr))
			continue
		}
		rows.ids = append(rows.ids, id)
		rows.ewma, rows.cusum = append(rows.ewma, string(ewma)), append(rows.cusum, string(cusum))
	}
	return rows, err
}

func (s *Service) countModels() {
	n := 0
	for _, st := range s.latency {
		n += len(st.models)
	}
	s.cfg.Metrics.DetectionModels(n)
}

// endModels ends this lead's models. They are saved when the process stops, because the lock is still
// held until Lead returns; after losing the lead the row belongs to the next leader.
func (s *Service) endModels() {
	if s.cfg.Detection == DetectionOff {
		return
	}
	if s.latency != nil && s.cfg.Stopping != nil && s.cfg.Stopping() {
		s.dropModels()
		s.saveModels(context.Background(), stopTimeout)
	}
	s.latency = nil
	s.countModels()
}

// afterCommit records the committed batch, logs verdict changes, then acknowledges and publishes.
func (s *Service) afterCommit(ctx context.Context, items []item, b *Batch, c Committed) {
	s.warned.add(c.Warned, b.Now)
	s.cfg.Metrics.Committed(s.cfg.Now(), len(b.Results), b.Applied)
	s.logDetection(b.Detection)
	newest := map[string]string{} // monitor → traceparent of its newest entry in the batch
	for _, it := range items {
		if it.entry.Source != kapb.ResultEntry_SOURCE_WATERMARK {
			newest[it.entry.Result.GetMonitorId()] = it.entry.Traceparent
		}
	}
	for _, a := range b.Applied {
		if a.Known && a.From != a.State.Verdict {
			mon := a.Round.Key.MonitorID
			s.log.Info("verdict changed", "monitor_id", mon, "from", string(a.From), "to", string(a.State.Verdict),
				"scheduled_at_ms", a.Round.Key.ScheduledAtMs, "trace_id", pipeline.TraceID(newest[mon]))
		}
	}
	s.finish(ctx, items, c)
}

// finish acknowledges the entries, trims the stream, publishes live updates and, when the commit
// queued alerts, nudges the notifier (D49). A failed nudge only logs and counts: the notifier
// also polls.
func (s *Service) finish(ctx context.Context, items []item, c Committed) {
	ids := make([]string, len(items))
	for i, it := range items {
		ids[i] = it.msg.ID
	}
	if _, ok := retry(ctx, s.log, "ack", func(ctx context.Context) (struct{}, error) {
		return struct{}{}, s.stream.Ack(ctx, ids)
	}); !ok {
		return
	}
	if err := s.stream.Trim(ctx); err != nil && ctx.Err() == nil {
		s.log.Warn("trim", "err", err)
	}
	s.publish(ctx, c.Fresh)
	if c.Alerts > 0 {
		s.nudge(ctx, items)
	}
}

func (s *Service) nudge(ctx context.Context, items []item) {
	tp := ""
	for _, it := range items {
		if pipeline.ValidTraceparent(it.entry.Traceparent) {
			tp = it.entry.Traceparent
		}
	}
	if tp == "" {
		tp = pipeline.NewTraceparent()
	}
	b, err := kapb.MarshalJSON(&kapb.OutboxEvent{Traceparent: tp})
	if err != nil {
		s.log.Warn("encode outbox event", "err", err)
		return
	}
	if err := s.rdb.Publish(ctx, pipeline.OutboxEvents, b).Err(); err != nil && ctx.Err() == nil {
		s.cfg.Metrics.PublishFailed(pipeline.OutboxEvents)
		s.log.Warn("publish outbox nudge", "err", err, "trace_id", pipeline.TraceID(tp))
	}
}

var verdictPB = map[Verdict]kapb.Verdict{
	Up: kapb.Verdict_VERDICT_UP, Degraded: kapb.Verdict_VERDICT_DEGRADED,
	Down: kapb.Verdict_VERDICT_DOWN, Unknown: kapb.Verdict_VERDICT_UNKNOWN,
}

func (s *Service) publish(ctx context.Context, fresh []StoredResult) {
	byMon := map[string][]StoredResult{}
	var order []string
	for _, sr := range fresh {
		mon := sr.Entry.Result.GetMonitorId()
		if _, ok := byMon[mon]; !ok {
			order = append(order, mon)
		}
		byMon[mon] = append(byMon[mon], sr)
	}
	for _, mon := range order {
		rs := byMon[mon]
		slices.SortStableFunc(rs, func(x, y StoredResult) int {
			return cmp.Or(cmp.Compare(x.Entry.Result.GetScheduledAtMs(), y.Entry.Result.GetScheduledAtMs()),
				cmp.Compare(x.Entry.ReceivedAtMs, y.Entry.ReceivedAtMs))
		})
		lu := &kapb.LiveUpdate{MonitorId: mon, Verdict: kapb.Verdict_VERDICT_UNKNOWN, Regions: map[string]*kapb.RegionStatus{},
			Traceparent: rs[len(rs)-1].Entry.Traceparent}
		if st, ok := s.states[mon]; ok {
			if v, ok := verdictPB[st.Verdict]; ok {
				lu.Verdict = v
			}
			if !st.VerdictSince.IsZero() {
				lu.VerdictSinceMs = st.VerdictSince.UnixMilli()
			}
			for r, c := range st.Regions {
				lu.Regions[r] = &kapb.RegionStatus{Ok: c.OK, Ms: c.Ms}
			}
		}
		for _, sr := range rs {
			lu.Results = append(lu.Results, &kapb.LiveResult{Result: sr.Entry.Result, Late: sr.Late,
				IsAnomaly: sr.IsAnomaly, IsColdStart: sr.IsColdStart})
		}
		b, err := kapb.MarshalJSON(lu)
		if err != nil {
			s.log.Warn("encode live update", "err", err)
			continue
		}
		if err := s.rdb.Publish(ctx, pipeline.LiveChannel(mon), b).Err(); err != nil && ctx.Err() == nil {
			s.cfg.Metrics.PublishFailed(liveChannelName)
			s.log.Warn("publish live update", "monitor_id", mon, "err", err)
		}
	}
}
