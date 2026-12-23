package scheduler

import (
	"container/heap"
	"context"
	"log/slog"
	"time"

	"github.com/amh1k/keepalive-monitoring/pkg/kapb"
	"github.com/amh1k/keepalive-monitoring/pkg/pipeline"
)

// Heartbeat timings.
const (
	DefaultHeartbeatPoll = 2 * time.Second
	// DefaultMissSettle is how long after a deadline a miss is judged, so a ping sent just in time
	// is committed by then.
	DefaultMissSettle = 2 * time.Second
	// nudgeDelay gathers the nudges of jobs that ping together into one poll.
	nudgeDelay = 50 * time.Millisecond
	// heartbeatQuery bounds each heartbeat query: they share the loop that dispatches the checks.
	heartbeatQuery = 2 * time.Second
	missQueue      = 256
	maxNudges      = 1000
	// cronSlack is how early a ping may come and still be the run of a cron expression: a server's
	// clock can be a few seconds fast.
	cronSlack = time.Minute
)

// Values of a heartbeat entry (stream.proto).
const (
	HeartbeatRegion      = "hb"
	ErrorHeartbeatFailed = "HEARTBEAT_FAILED"
	ErrorHeartbeatMissed = "HEARTBEAT_MISSED"
	DetailIngestGap      = "INGEST_GAP"
)

// Results of a passed deadline (heartbeat_misses_total).
const (
	MissMissed    = "missed"
	MissIngestGap = "ingest_gap"
)

// Heartbeat is one cron job as stored. It has a period or a cron expression.
type Heartbeat struct {
	MonitorID   string
	PeriodS     int    // 0: see CronExpr
	CronExpr    string // "": see PeriodS
	Timezone    string // of CronExpr
	GraceS      int
	ArmedAt     time.Time
	LastPingAt  *time.Time // nil: waiting for the first ping, no deadline
	LastPingOK  bool
	LastRunMs   *int32
	PublishedAt *time.Time
	ProcessedAt *time.Time

	cron *cronPlan // CronExpr as read; nil: not read yet
}

// NextDue is when a job's next ping is expected, before the grace, or why its schedule can't be used.
type NextDue struct {
	At      time.Time // zero: none
	Error   string
	ArmedAt time.Time // of the row it was calculated from
}

// Period returns the time between runs; 0 for a cron expression.
func (h Heartbeat) Period() time.Duration { return time.Duration(h.PeriodS) * time.Second }

// baseMs is where counting starts, in whole ms: the later of the last ping and armed_at, rounded
// down to the ms an entry carries. Every leader gets the same number. ok is false before the first ping.
func (h Heartbeat) baseMs() (ms int64, ok bool) {
	if h.LastPingAt == nil {
		return 0, false
	}
	return max(h.LastPingAt.UnixMilli(), h.ArmedAt.UnixMilli()), true
}

// firstMs is the first deadline of a job with a period: base plus period and grace.
func (h Heartbeat) firstMs() (ms int64, ok bool) {
	base, ok := h.baseMs()
	if !ok || h.PeriodS <= 0 {
		return 0, false
	}
	return base + int64(h.PeriodS)*1000 + h.graceMs(), true
}

func (h Heartbeat) graceMs() int64 { return int64(h.GraceS) * 1000 }

func (h Heartbeat) deadlineAt(ms int64) (deadline, expected time.Time) {
	return time.UnixMilli(ms), time.UnixMilli(ms - h.graceMs())
}

func (h Heartbeat) plan() *cronPlan {
	if h.cron != nil {
		return h.cron
	}
	return newCronPlan(h.CronExpr, h.Timezone)
}

// NextMiss returns the first deadline after `after`, and when the ping was expected (deadline -
// grace). With a period, deadline n is max(last ping, armed) + n × period + grace, n ≥ 1. With a cron
// expression it is the n-th expected time after max(last ping, armed) + 1 minute, plus grace.
func (h Heartbeat) NextMiss(after time.Time) (deadline, expected time.Time, ok bool) {
	if h.CronExpr != "" {
		base, ok := h.baseMs()
		if !ok {
			return time.Time{}, time.Time{}, false
		}
		// The expected times don't depend on the base, so this is one step however old it is.
		from := max(base+cronSlack.Milliseconds(), after.UnixMilli()-h.graceMs())
		t := h.plan().next(time.UnixMilli(from))
		if t.IsZero() {
			return time.Time{}, time.Time{}, false
		}
		deadline, expected = h.deadlineAt(t.UnixMilli() + h.graceMs())
		return deadline, expected, true
	}
	first, ok := h.firstMs()
	if !ok {
		return time.Time{}, time.Time{}, false
	}
	p := int64(h.PeriodS) * 1000
	ms := first
	if late := after.UnixMilli() - first; late >= 0 {
		ms = first + (late/p+1)*p
	}
	deadline, expected = h.deadlineAt(ms)
	return deadline, expected, true
}

// lastMiss returns the latest deadline at or before at; ok is false when none has passed.
func (h Heartbeat) lastMiss(at time.Time) (deadline time.Time, ok bool) {
	if h.CronExpr != "" {
		base, ok := h.baseMs()
		if !ok {
			return time.Time{}, false
		}
		t := h.plan().last(time.UnixMilli(base+cronSlack.Milliseconds()), time.UnixMilli(at.UnixMilli()-h.graceMs()))
		if t.IsZero() {
			return time.Time{}, false
		}
		deadline, _ = h.deadlineAt(t.UnixMilli() + h.graceMs())
		return deadline, true
	}
	first, ok := h.firstMs()
	late := at.UnixMilli() - first
	if !ok || late < 0 {
		return time.Time{}, false
	}
	p := int64(h.PeriodS) * 1000
	deadline, _ = h.deadlineAt(first + late/p*p)
	return deadline, true
}

// nextDue is what the web app shows. A cron expression has a next run before the first ping too: a
// new monitor's owner sees that the expression was understood. It is no deadline.
func (h Heartbeat) nextDue(now time.Time) NextDue {
	d := NextDue{ArmedAt: h.ArmedAt}
	if h.CronExpr != "" {
		p := h.plan()
		d.Error = p.problem
		if h.LastPingAt == nil {
			d.At = p.next(time.UnixMilli(max(h.ArmedAt.Add(cronSlack).UnixMilli(), now.UnixMilli())))
			return d
		}
	}
	_, d.At, _ = h.NextMiss(now)
	return d
}

func (h Heartbeat) sameExpression(o Heartbeat) bool {
	return h.CronExpr == o.CronExpr && h.Timezone == o.Timezone
}

// sameSchedule reports whether both have the same deadlines.
func (h Heartbeat) sameSchedule(o Heartbeat) bool {
	a, ok1 := h.baseMs()
	b, ok2 := o.baseMs()
	return ok1 == ok2 && a == b && h.PeriodS == o.PeriodS && h.GraceS == o.GraceS && h.sameExpression(o)
}

func (h Heartbeat) unpublished() bool {
	return h.LastPingAt != nil && (h.PublishedAt == nil || h.LastPingAt.After(*h.PublishedAt))
}

// GapLead is how long before the expected time an outage of ours can still explain a missing ping:
// a tenth of the period, at least 60 s and at most 1 h. A cron expression (period 0) names the time
// itself, so it gets the 60 s.
func GapLead(period time.Duration) time.Duration {
	return min(max(period/10, time.Minute), time.Hour)
}

// heartbeatEntry is the part every heartbeat entry shares. received_at_ms is the round's own time,
// not the time of publishing: a ping published after an outage, or a miss published after the
// settle time, would otherwise be late and not count.
func heartbeatEntry(monitorID, probeID string, at time.Time) *kapb.ResultEntry {
	ms := at.UnixMilli()
	return &kapb.ResultEntry{
		Result: &kapb.CheckResult{
			RoundId: RoundID(monitorID, at), MonitorId: monitorID, Region: HeartbeatRegion, ProbeId: probeID,
			ScheduledAtMs: ms, StartedAtMs: ms,
		},
		ExpectedRegions: []string{HeartbeatRegion}, Quorum: 1, DeadlineMs: ms, ReceivedAtMs: ms,
	}
}

// PingEntry is the entry of h's last ping, which must be set.
//
// Its key can't be a miss's: every deadline is at least a minute after the last ping, and a miss is
// only reported when no ping is stored for it after the settle time, so a later ping is newer.
func PingEntry(h Heartbeat) *kapb.ResultEntry {
	e := heartbeatEntry(h.MonitorID, "api", *h.LastPingAt)
	e.Source = kapb.ResultEntry_SOURCE_HEARTBEAT_PING
	e.Result.Ok = h.LastPingOK
	if !h.LastPingOK {
		e.Result.ErrorClass = ErrorHeartbeatFailed
	}
	if h.LastRunMs != nil {
		run := *h.LastRunMs
		e.Result.Timings = &kapb.Timings{TotalMs: &run}
	}
	return e
}

// MissEntry is the entry of a passed deadline. With ingestGap our own outage may explain it, and
// the round becomes UNKNOWN (D84).
func MissEntry(monitorID string, deadline time.Time, ingestGap bool) *kapb.ResultEntry {
	e := heartbeatEntry(monitorID, "scheduler", deadline)
	if ingestGap {
		e.Source = kapb.ResultEntry_SOURCE_PROBE_UNAVAILABLE
		e.Result.ErrorClass, e.Result.ErrorDetail = ErrorProbeUnavailable, DetailIngestGap
		return e
	}
	e.Source = kapb.ResultEntry_SOURCE_HEARTBEAT_MISSED
	e.Result.ErrorClass = ErrorHeartbeatMissed
	return e
}

// HeartbeatStore is the part of Store the heartbeats need.
type HeartbeatStore interface {
	LoadHeartbeats(ctx context.Context) ([]Heartbeat, error)
	LoadHeartbeat(ctx context.Context, id string) (Heartbeat, bool, error)
	UnpublishedPings(ctx context.Context) ([]Heartbeat, error)
	MarkPublished(ctx context.Context, pings map[string]time.Time) error
	RewindPublished(ctx context.Context) (int64, error)
	SetNextDue(ctx context.Context, due map[string]NextDue) error
}

type hbItem struct {
	h     Heartbeat
	due   time.Time // the deadline to judge next
	index int       // place in the heap; -1 while the judge has it
}

type hbHeap []*hbItem

func (h hbHeap) Len() int           { return len(h) }
func (h hbHeap) Less(i, j int) bool { return h[i].due.Before(h[j].due) }
func (h hbHeap) Swap(i, j int)      { h[i], h[j] = h[j], h[i]; h[i].index = i; h[j].index = j }
func (h *hbHeap) Push(x any)        { it := x.(*hbItem); it.index = len(*h); *h = append(*h, it) }
func (h *hbHeap) Pop() any {
	old := *h
	it := old[len(old)-1]
	old[len(old)-1] = nil
	*h = old[:len(old)-1]
	it.index = -1
	return it
}

// missJob is a passed deadline handed to the judge; missVerdict is its answer.
type missJob struct {
	id       string
	deadline time.Time
	window   Span
}

type missVerdict struct {
	id       string
	deadline time.Time
	blamed   bool
}

// heartbeats publishes cron job pings and missed deadlines for one leadership. Only Lead's
// goroutine calls its methods and touches its fields, except judge, which only uses the channels.
// One goroutine reads the row and publishes, so a monitor's entries are in time order.
type heartbeats struct {
	ctx     context.Context
	store   HeartbeatStore
	sink    Sink
	metrics *Metrics
	log     *slog.Logger
	now     func() time.Time
	settle  time.Duration

	byID   map[string]*hbItem // jobs that have a deadline
	h      hbHeap             // the ones not being judged
	due    map[string]NextDue // answers to store with the next poll
	nudges map[string]string  // monitor → traceparent of the API request that stored its ping
	rewind bool
	reload bool

	jobs     chan missJob
	verdicts chan missVerdict
}

func newHeartbeats(ctx context.Context, store HeartbeatStore, sink Sink, settle time.Duration, m *Metrics, log *slog.Logger) *heartbeats {
	return &heartbeats{
		ctx: ctx, store: store, sink: sink, metrics: m, log: log, now: time.Now, settle: settle,
		byID: map[string]*hbItem{}, due: map[string]NextDue{}, nudges: map[string]string{},
		rewind: true, reload: true,
		jobs: make(chan missJob, missQueue), verdicts: make(chan missVerdict),
	}
}

// judge asks blames about each passed deadline, one at a time, until ctx is done. It can wait 15 s
// for an answer, so it runs beside Lead's loop.
func (b *heartbeats) judge(ctx context.Context, blames func(context.Context, Span) bool) {
	for {
		select {
		case <-ctx.Done():
			return
		case j := <-b.jobs:
			v := missVerdict{j.id, j.deadline, blames(ctx, j.window)}
			select {
			case b.verdicts <- v:
			case <-ctx.Done():
				return
			}
		}
	}
}

func (b *heartbeats) query() (context.Context, context.CancelFunc) {
	return context.WithTimeout(b.ctx, heartbeatQuery)
}

func (b *heartbeats) failed(what string, err error) {
	if b.ctx.Err() == nil {
		b.log.Warn(what+" failed, retrying with the next poll", "err", err)
	}
}

// resync makes the next poll reload every job and rewind unconfirmed pings.
func (b *heartbeats) resync() { b.rewind, b.reload = true, true }

// nudge notes a ka:events:heartbeat message and reports whether to poll soon.
func (b *heartbeats) nudge(payload string) bool {
	ev := &kapb.HeartbeatEvent{}
	if err := kapb.UnmarshalJSON([]byte(payload), ev); err != nil || ev.GetMonitorId() == "" {
		b.log.Warn("ignoring a malformed heartbeat event", "err", err)
		return false
	}
	if pipeline.ValidTraceparent(ev.GetTraceparent()) && len(b.nudges) < maxNudges {
		b.nudges[ev.GetMonitorId()] = ev.GetTraceparent()
	}
	return true
}

// poll publishes new pings, then hands passed deadlines to the judge. It stops at the first
// database error: nothing is reported missing while the pings can't be read.
func (b *heartbeats) poll() {
	if b.ctx.Err() != nil {
		return
	}
	if b.rewind {
		ctx, cancel := b.query()
		n, err := b.store.RewindPublished(ctx)
		cancel()
		if err != nil {
			b.failed("rewinding unconfirmed pings", err)
			return
		}
		b.rewind = false
		if n > 0 {
			b.log.Info("publishing unconfirmed pings again", "count", n)
		}
	}
	if b.reload {
		ctx, cancel := b.query()
		hs, err := b.store.LoadHeartbeats(ctx)
		cancel()
		if err != nil {
			b.failed("loading heartbeats", err)
			return
		}
		b.reload = false
		b.replaceAll(hs)
	}
	if !b.publishPings() {
		return
	}
	b.queueMisses()
	if len(b.due) == 0 {
		return
	}
	ctx, cancel := b.query()
	defer cancel()
	if err := b.store.SetNextDue(ctx, b.due); err != nil {
		b.failed("storing the next expected pings", err)
		return
	}
	clear(b.due)
}

func (b *heartbeats) replaceAll(hs []Heartbeat) {
	live := make(map[string]struct{}, len(hs))
	for _, h := range hs {
		live[h.MonitorID] = struct{}{}
		b.upsert(h)
	}
	for id := range b.byID {
		if _, ok := live[id]; !ok {
			b.remove(id)
		}
	}
}

// upsert stores a job as just read. With unchanged deadlines it keeps its place, so a deadline that
// waits to be judged still is. Otherwise it starts at the latest passed deadline, not at every one
// since the last ping.
func (b *heartbeats) upsert(h Heartbeat) {
	now := b.now()
	it, known := b.byID[h.MonitorID]
	if h.CronExpr != "" {
		if known && it.h.sameExpression(h) {
			h.cron = it.h.cron
		} else {
			h.cron = newCronPlan(h.CronExpr, h.Timezone)
		}
	}
	if known && it.h.sameSchedule(h) {
		it.h = h
		b.due[h.MonitorID] = h.nextDue(now)
		return
	}
	b.remove(h.MonitorID)
	b.due[h.MonitorID] = h.nextDue(now)
	next, _, ok := h.NextMiss(now)
	if !ok {
		return
	}
	if passed, ok := h.lastMiss(now); ok {
		next = passed
	}
	it = &hbItem{h: h, due: next}
	b.byID[h.MonitorID] = it
	heap.Push(&b.h, it)
}

// remove forgets a job. A verdict that is still coming finds nothing and is dropped.
func (b *heartbeats) remove(id string) {
	delete(b.due, id)
	it, ok := b.byID[id]
	if !ok {
		return
	}
	if it.index >= 0 {
		heap.Remove(&b.h, it.index)
	}
	delete(b.byID, id)
}

// reloadOne applies a monitor event.
func (b *heartbeats) reloadOne(id string) {
	ctx, cancel := b.query()
	defer cancel()
	h, found, err := b.store.LoadHeartbeat(ctx, id)
	switch {
	case err != nil:
		b.failed("reloading a heartbeat", err)
		b.reload = true
	case found:
		b.upsert(h)
	default:
		b.remove(id)
	}
}

// publishPings publishes every ping that isn't yet; false after a database error.
func (b *heartbeats) publishPings() bool {
	ctx, cancel := b.query()
	defer cancel()
	hs, err := b.store.UnpublishedPings(ctx)
	if err != nil {
		b.failed("reading new pings", err)
		return false
	}
	ok := b.publish(hs)
	if len(hs) < maxPingsPerPoll {
		clear(b.nudges) // the rest were published before, or belong to paused monitors
	}
	return ok
}

// publish hands pings to the publisher, then marks them. "Published" only means that: an entry that
// never reaches the evaluator is published again by RewindPublished (D103).
func (b *heartbeats) publish(hs []Heartbeat) bool {
	if len(hs) == 0 {
		return true
	}
	if b.ctx.Err() != nil {
		return false
	}
	out := make([]Outgoing, 0, len(hs))
	marks := make(map[string]time.Time, len(hs))
	for _, h := range hs {
		tp, ok := b.nudges[h.MonitorID]
		if !ok {
			tp = pipeline.NewTraceparent()
		}
		out = append(out, Outgoing{Entry: PingEntry(h), Traceparent: tp})
		marks[h.MonitorID] = *h.LastPingAt
		b.upsert(h)
	}
	b.sink.Receive(func(int64) []Outgoing { return out })
	b.metrics.HeartbeatPings(len(out))
	ctx, cancel := b.query()
	defer cancel()
	if err := b.store.MarkPublished(ctx, marks); err != nil {
		b.failed("marking pings as published", err) // they go out twice, which is harmless
		return false
	}
	return true
}

// queueMisses hands every deadline that passed a settle time ago to the judge. With a full queue
// the rest stay in the heap for the next poll.
func (b *heartbeats) queueMisses() {
	settled := b.now().Add(-b.settle)
	for len(b.h) > 0 && !b.h[0].due.After(settled) {
		it := b.h[0]
		if d, ok := it.h.lastMiss(settled); ok && d.After(it.due) {
			it.due = d // after a stall only the latest counts
		}
		expected := it.due.Add(-time.Duration(it.h.GraceS) * time.Second)
		job := missJob{it.h.MonitorID, it.due, Span{expected.Add(-GapLead(it.h.Period())), it.due}}
		select {
		case b.jobs <- job:
			heap.Pop(&b.h)
		default:
			heap.Fix(&b.h, 0)
			b.log.Warn("too many missed deadlines to judge at once; the rest wait", "waiting", len(b.h))
			return
		}
	}
}

// onVerdict publishes a judged deadline, if the row as stored now still misses it.
func (b *heartbeats) onVerdict(v missVerdict) {
	it, ok := b.byID[v.id]
	if b.ctx.Err() != nil || !ok || it.index >= 0 || !it.due.Equal(v.deadline) {
		return // paused, deleted or changed meanwhile
	}
	ctx, cancel := b.query()
	h, found, err := b.store.LoadHeartbeat(ctx, v.id)
	cancel()
	switch {
	case err != nil:
		b.failed("reading a heartbeat before reporting a miss", err)
		heap.Push(&b.h, it) // judged again: the outage that stopped us may have stopped the ping
		return
	case !found:
		b.remove(v.id)
		return
	case !h.sameSchedule(it.h): // a ping arrived, or the schedule was changed
		b.upsert(h)
		return
	}
	if h.unpublished() && !b.publish([]Heartbeat{h}) {
		heap.Push(&b.h, it)
		return
	}
	if b.ctx.Err() != nil {
		return
	}
	b.sink.Receive(func(int64) []Outgoing {
		return []Outgoing{{Entry: MissEntry(v.id, v.deadline, v.blamed), Traceparent: pipeline.NewTraceparent()}}
	})
	result := MissMissed
	if v.blamed {
		result = MissIngestGap
	}
	b.metrics.HeartbeatMiss(result)
	b.log.Info("cron job deadline passed", "monitor_id", v.id, "deadline_ms", v.deadline.UnixMilli(), "result", result)
	h.cron = it.h.cron // the same schedule
	next, _, ok := h.NextMiss(v.deadline)
	if !ok { // only a rule change of a time zone could do this
		b.remove(v.id)
		return
	}
	it.h, it.due = h, next
	heap.Push(&b.h, it)
	b.due[v.id] = h.nextDue(b.now())
}
