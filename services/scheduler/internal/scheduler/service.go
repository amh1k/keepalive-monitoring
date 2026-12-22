package scheduler

import (
	"context"
	"log/slog"
	"net/http"
	"sync"
	"sync/atomic"
	"time"

	"github.com/redis/go-redis/v9"

	"github.com/amh1k/keepalive-monitoring/pkg/kapb"
	"github.com/amh1k/keepalive-monitoring/pkg/pipeline"
	"github.com/amh1k/keepalive-monitoring/pkg/secrets"
)

// DefaultTick is the dispatch tick when KA_TICK is unset.
const DefaultTick = 20 * time.Second

// Config configures the leader's loop. Zero values take the defaults.
type Config struct {
	Tick    time.Duration // default 20 s
	Resync  time.Duration // default 5 min
	CatchUp time.Duration // default Tick + 5 s (D8)
	Probes  map[string]Probe
	Stream  string // default pipeline.ResultsStream
	Events  string // default pipeline.MonitorEvents
	Keys    *secrets.KeyRing
	Metrics *Metrics // nil = no metrics
	// Concurrency is the most probe calls in flight per region (KA_PROBE_CONCURRENCY, D32);
	// 0 = DefaultConcurrency.
	Concurrency int
	// FastLaneCap is the monthly fast-lane invocation budget (KA_FAST_LANE_MONTHLY_CAP, D60);
	// 0 = DefaultFastLaneCap.
	FastLaneCap int64
	// ExemptHosts skip the per-host cap (KA_POLITENESS_EXEMPT_HOSTS, D61): lowercased, no port.
	ExemptHosts []string
	// FollowUpEvery is the gap between break-it follow-ups; 0 = pipeline.FollowUpEvery.
	FollowUpEvery time.Duration
	// IngestHealthURL answers when cron job pings can reach us (KA_INGEST_HEALTH_URL, D84); "" = always.
	IngestHealthURL string
	HeartbeatPoll   time.Duration // default 2 s
	MissSettle      time.Duration // default 2 s: how long after its deadline a miss is judged
	HeartbeatEvents string        // default pipeline.HeartbeatEvents
	IngestOKKey     string        // default pipeline.IngestOKKey
	IngestGapsKey   string        // default pipeline.IngestGapsKey
}

// Service is the scheduler's leader work.
type Service struct {
	cfg    Config
	store  *Store
	rdb    redis.UniversalClient
	client *http.Client
	log    *slog.Logger

	// The current leadership's dispatcher, fleet, ping address checks and schedule size, for the gauges.
	disp   atomic.Pointer[Dispatcher]
	fleet  atomic.Pointer[Fleet]
	ingest atomic.Pointer[Ingest]
	size   atomic.Int64
}

// InFlight is the number of probe calls in flight to region; 0 when not leading.
func (s *Service) InFlight(region string) int {
	if d := s.disp.Load(); d != nil {
		return d.InFlight(region)
	}
	return 0
}

// Health is region's probe health as last reported; known is false when not leading or before
// the region's first successful call.
func (s *Service) Health(region string) (healthy, known bool) {
	if f := s.fleet.Load(); f != nil {
		return f.Health(region)
	}
	return false, false
}

// IngestUp reports whether the ping address answered the last check; known is false when not leading
// or before the first check.
func (s *Service) IngestUp() (up, known bool) {
	if g := s.ingest.Load(); g != nil {
		return g.Up()
	}
	return false, false
}

// ScheduleSize is the number of monitors in the leader's schedule; 0 when not leading.
func (s *Service) ScheduleSize() int { return int(s.size.Load()) }

// NewService returns a service; run Lead while holding the scheduler lock.
func NewService(cfg Config, store *Store, rdb redis.UniversalClient, client *http.Client, log *slog.Logger) *Service {
	if cfg.Tick <= 0 {
		cfg.Tick = DefaultTick
	}
	if cfg.Resync <= 0 {
		cfg.Resync = 5 * time.Minute
	}
	if cfg.CatchUp <= 0 {
		cfg.CatchUp = cfg.Tick + 5*time.Second
	}
	if cfg.Stream == "" {
		cfg.Stream = pipeline.ResultsStream
	}
	if cfg.Events == "" {
		cfg.Events = pipeline.MonitorEvents
	}
	if cfg.HeartbeatEvents == "" {
		cfg.HeartbeatEvents = pipeline.HeartbeatEvents
	}
	if cfg.HeartbeatPoll <= 0 {
		cfg.HeartbeatPoll = DefaultHeartbeatPoll
	}
	if cfg.MissSettle <= 0 {
		cfg.MissSettle = DefaultMissSettle
	}
	if log == nil {
		log = slog.New(slog.DiscardHandler)
	}
	if client == nil {
		client = http.DefaultClient
	}
	return &Service{cfg: cfg, store: store, rdb: rdb, client: client, log: log}
}

// leaderRun is the state of one Lead call; only Lead's goroutine touches it.
type leaderRun struct {
	*Service
	ctx      context.Context
	schedule *Schedule
	disp     *Dispatcher
	wg       sync.WaitGroup
	budget   *FastLaneBudget
	follow   followUps
	deferred []Round // fast-lane rounds over the budget, sent with the next tick
	hb       *heartbeats
}

// Lead runs while this replica holds the lock: load monitors, subscribe to events, dispatch on every
// tick, publish. When ctx is done it returns and drops in-flight work; the next leader re-sends it (D8).
func (s *Service) Lead(ctx context.Context) {
	pub := NewPublisher(s.rdb, PublisherConfig{Stream: s.cfg.Stream, OnDrop: s.cfg.Metrics.Dropped}, s.log)
	fleet := NewFleet(s.store, s.log)
	r := &leaderRun{
		Service:  s,
		ctx:      ctx,
		schedule: NewSchedule(),
		budget:   &FastLaneBudget{RDB: s.rdb, Cap: s.cfg.FastLaneCap, Log: s.log},
		follow:   followUps{byID: map[string]*followUp{}},
		disp: &Dispatcher{
			Probes: s.cfg.Probes, Client: s.client, Sink: pub, Log: s.log,
			Report: func(c CallReport) {
				s.cfg.Metrics.Call(c)
				fleet.Record(c)
			},
			Concurrency: s.cfg.Concurrency,
			Hosts:       NewHostLimiter(1, int(s.cfg.Tick/time.Second), s.cfg.ExemptHosts...),
			Skipped:     s.cfg.Metrics.Skipped,
		},
	}
	ingest := NewIngest(IngestConfig{URL: s.cfg.IngestHealthURL, OKKey: s.cfg.IngestOKKey,
		GapsKey: s.cfg.IngestGapsKey, Log: s.log}, s.rdb)
	r.hb = newHeartbeats(ctx, s.store, pub, s.cfg.MissSettle, s.cfg.Metrics, s.log)
	s.disp.Store(r.disp)
	s.fleet.Store(fleet)
	s.ingest.Store(ingest)
	defer func() {
		s.disp.Store(nil)
		s.fleet.Store(nil)
		s.ingest.Store(nil)
		s.size.Store(0)
	}()
	defer r.wg.Wait()
	defer r.follow.stop() // leadership ends: pending follow-ups are dropped
	r.wg.Go(func() { pub.Run(ctx) })
	r.wg.Go(func() { fleet.Run(ctx, 5*time.Second) })
	r.wg.Go(func() { ingest.Run(ctx) })
	r.wg.Go(func() { r.hb.judge(ctx, ingest.Blames) })

	// Subscribe before loading, so no change between the load and the subscription is missed.
	sub := s.rdb.Subscribe(ctx, s.cfg.Events, s.cfg.HeartbeatEvents)
	defer sub.Close()
	events := sub.Channel()

	if !r.loadAll() {
		return
	}
	// Send the takeover catch-up slots (D8) now. Waiting for the first tick could let a monitor's
	// next slot fall due as well, and PopDue sends only the latest, dropping the catch-up slot.
	r.dispatchDue(time.Now())
	resync := time.NewTicker(s.cfg.Resync)
	defer resync.Stop()
	nominal := nextTick(time.Now(), s.cfg.Tick)
	tick := time.NewTimer(time.Until(nominal))
	defer tick.Stop()
	poll := time.NewTimer(0) // the first poll loads the heartbeats
	defer poll.Stop()
	pollSoon := false
	for {
		s.size.Store(int64(r.schedule.Len()))
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
			now := time.Now()
			// The timer is monotonic, the mark is wall time: a clock being slewed can fire it a few ms
			// early, and this mark would then be ticked twice. A real step back is left to nextTick.
			if early := nominal.Sub(now); early > 0 && early < 100*time.Millisecond {
				tick.Reset(early)
				continue
			}
			r.onTick(now, nominal)
			nominal = nextTick(now, s.cfg.Tick)
			tick.Reset(time.Until(nominal))
		case msg, ok := <-events:
			if !ok {
				return
			}
			if msg.Channel != s.cfg.HeartbeatEvents {
				r.onEvent(msg.Payload)
			} else if r.hb.nudge(msg.Payload) && !pollSoon {
				pollSoon = true
				poll.Reset(nudgeDelay)
			}
		case <-poll.C:
			pollSoon = false
			r.hb.poll()
			poll.Reset(s.cfg.HeartbeatPoll)
		case v := <-r.hb.verdicts:
			r.hb.onVerdict(v)
		case <-resync.C:
			r.resync()
			r.hb.resync()
		case <-r.follow.C():
			r.onFollowUps(time.Now())
		}
	}
}

func nextTick(now time.Time, tick time.Duration) time.Time { return now.Truncate(tick).Add(tick) }

// loadAll loads every monitor, retrying each second until it works or ctx is done.
func (r *leaderRun) loadAll() bool {
	for {
		ms, err := r.store.LoadMonitors(r.ctx)
		if err == nil {
			now := time.Now()
			for _, m := range ms {
				r.schedule.Upsert(m, FirstRun(now, m, r.cfg.CatchUp))
			}
			r.log.Info("loaded monitors", "count", len(ms))
			return true
		}
		if r.ctx.Err() != nil {
			return false
		}
		r.log.Warn("loading monitors failed, retrying", "err", err)
		select {
		case <-r.ctx.Done():
			return false
		case <-time.After(time.Second):
		}
	}
}

// onTick records how late the tick fired against its nominal time, then dispatches what is due.
func (r *leaderRun) onTick(now, nominal time.Time) {
	r.cfg.Metrics.Drift(now.Sub(nominal))
	r.dispatchDue(now)
}

func (r *leaderRun) dispatchDue(now time.Time) {
	var rounds []Round
	// Fast-lane rounds that lost the budget go out with this tick, rescheduled to it.
	for _, rd := range r.deferred {
		rd.ScheduledAt = time.UnixMilli(now.UnixMilli())
		rounds = append(rounds, rd)
	}
	r.deferred = nil
	for _, d := range r.schedule.PopDue(now) {
		if rd, ok := r.round(d.Monitor, d.ScheduledAt, pipeline.NewTraceparent()); ok {
			rounds = append(rounds, rd)
		}
	}
	r.dispatch(rounds, now, TickDeadline(now))
}

func (r *leaderRun) round(m Monitor, at time.Time, traceparent string) (Round, bool) {
	spec, err := BuildSpec(m, r.cfg.Keys)
	if err != nil {
		r.log.Error("cannot build the check, skipping it", "monitor_id", m.ID, "err", err)
		return Round{}, false
	}
	return Round{Monitor: m, ScheduledAt: at, Spec: spec, Traceparent: traceparent}, true
}

func (r *leaderRun) dispatch(rounds []Round, now, deadline time.Time) {
	if len(rounds) == 0 {
		return
	}
	r.wg.Go(func() { r.disp.Dispatch(r.ctx, rounds, now, deadline) })
}

// nextSlot is the monitor's first slot after now.
func nextSlot(now time.Time, m Monitor) time.Time {
	iv := m.Interval()
	return SlotAtOrBefore(now, iv, Jitter(m.ID, iv)).Add(iv)
}

// onEvent applies one ka:events:monitor message (protobuf JSON MonitorEvent).
func (r *leaderRun) onEvent(payload string) {
	ev := &kapb.MonitorEvent{}
	if err := kapb.UnmarshalJSON([]byte(payload), ev); err != nil || ev.GetMonitorId() == "" {
		r.log.Warn("ignoring a malformed monitor event", "err", err)
		return
	}
	id := ev.GetMonitorId()
	m, found, err := r.store.LoadMonitor(r.ctx, id)
	if err != nil {
		r.log.Warn("reloading a monitor failed; the re-sync will repair it", "monitor_id", id, "err", err)
		return
	}
	old, known := r.schedule.Get(id)
	if !found {
		r.schedule.Remove(id)
		if !known { // not a check: maybe a cron job
			r.hb.reloadOne(id)
		}
		return
	}
	now := time.Now()
	if ev.GetOp() == kapb.MonitorEvent_OP_FAST_LANE {
		// Break-it (D59): the round uses the monitor as just reloaded (a TLS swap changes its target).
		r.upsertChanged(m, now)
		r.onFastLane(m, ev, now)
		return
	}
	if known && old.ConfigVersion == m.ConfigVersion {
		return
	}
	if !known && ev.GetOp() == kapb.MonitorEvent_OP_CREATED {
		// Fast lane: the first check of a new monitor goes out at once. It keeps the event's
		// traceparent, so the API request and the first results share one trace id (D40).
		r.fastRound(m, now, KindCreated, ev.GetTraceparent())
	}
	r.upsertChanged(m, now)
}

// upsertChanged stores a changed monitor. With the same interval it keeps its next run, so a slot
// that is due but not yet dispatched still goes out; otherwise it moves to its first slot after now.
func (r *leaderRun) upsertChanged(m Monitor, now time.Time) {
	if it, ok := r.schedule.byID[m.ID]; ok && it.m.IntervalS == m.IntervalS {
		r.schedule.Upsert(m, it.next)
		return
	}
	r.schedule.Upsert(m, nextSlot(now, m))
}

// resync reloads every monitor and applies the difference by (id, config_version) (D9).
func (r *leaderRun) resync() {
	ms, err := r.store.LoadMonitors(r.ctx)
	if err != nil {
		r.log.Warn("re-sync failed", "err", err)
		return
	}
	now := time.Now()
	live := make(map[string]struct{}, len(ms))
	for _, m := range ms {
		live[m.ID] = struct{}{}
		if old, ok := r.schedule.Get(m.ID); ok && old.ConfigVersion == m.ConfigVersion {
			continue
		}
		r.upsertChanged(m, now)
	}
	var gone []string
	for id := range r.schedule.byID {
		if _, ok := live[id]; !ok {
			gone = append(gone, id)
		}
	}
	for _, id := range gone {
		r.schedule.Remove(id)
	}
}
