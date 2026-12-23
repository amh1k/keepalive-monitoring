package evaluator

import (
	"cmp"
	"slices"
)

// Close reasons.
const (
	ReasonAllReported = "ALL_REPORTED"
	ReasonDeadline    = "DEADLINE"
)

// RoundKey identifies a round.
type RoundKey struct {
	MonitorID     string
	ScheduledAtMs int64
}

// Round is one round being assembled, or decided and waiting to be taken.
type Round struct {
	Key                        RoundKey
	ExpectedRegions            []string
	Quorum                     int
	DispatchedAtMs, DeadlineMs int64
	Settled                    map[string]Vote // first entry per region; PROBE_UNAVAILABLE settles with Eligible false (D5)
	Verdict                    Verdict
	Reporting, Failures        int
	Reason                     string // "ALL_REPORTED" | "DEADLINE"; empty while undecided
	LastReceivedAtMs           int64  // newest ReceivedAtMs of the entries that settled it; 0 for restored and heartbeat rounds
	UnjudgedAtMs               int64  // a missed run found by a second look: the deadline that passed; else 0
	Traceparent                string // the newest settling entry's; "" for restored rounds until they close
}

// heartbeat reports whether this is a cron job's round.
func (r *Round) heartbeat() bool { return slices.Contains(r.ExpectedRegions, heartbeatRegion) }

func (r *Round) decided() bool { return r.Reason != "" }

// decide counts only the expected regions, so reporting never exceeds len(ExpectedRegions) (the
// rounds_counts CHECK) even if a stray region slipped into Settled.
func (r *Round) decide(reason string) {
	votes := make([]Vote, 0, len(r.ExpectedRegions))
	for _, reg := range r.ExpectedRegions {
		if v, ok := r.Settled[reg]; ok {
			votes = append(votes, v)
		}
	}
	r.Verdict, r.Reporting, r.Failures = Decide(len(r.ExpectedRegions), r.Quorum, votes)
	r.Reason = reason
}

func (r *Round) allSettled() bool {
	for _, reg := range r.ExpectedRegions {
		if _, ok := r.Settled[reg]; !ok {
			return false
		}
	}
	return true
}

// Added reports what Add did. New is true when the entry started the round; Late when it was
// received after the round's deadline.
type Added struct {
	New, Late bool
	Round     *Round
}

// Assembler groups entries into rounds and decides them. It is driven strictly in stream order,
// so a backlog is judged exactly as live processing would have judged it.
type Assembler struct {
	rounds    map[RoundKey]*Round
	byMonitor map[string][]*Round // rounds not yet taken, sorted by scheduled time
	watermark int64
}

// NewAssembler returns an empty Assembler with watermark 0.
func NewAssembler() *Assembler {
	return &Assembler{rounds: map[RoundKey]*Round{}, byMonitor: map[string][]*Round{}}
}

func (a *Assembler) insert(r *Round) {
	if r.Settled == nil {
		r.Settled = map[string]Vote{}
	}
	a.rounds[r.Key] = r
	list := a.byMonitor[r.Key.MonitorID]
	i, _ := slices.BinarySearchFunc(list, r.Key.ScheduledAtMs, func(x *Round, t int64) int {
		return cmp.Compare(x.Key.ScheduledAtMs, t)
	})
	a.byMonitor[r.Key.MonitorID] = slices.Insert(list, i, r)
}

// Restore puts back an open round loaded from Postgres after a failover.
func (a *Assembler) Restore(r *Round) {
	if _, ok := a.rounds[r.Key]; ok {
		return
	}
	// Postgres stores every result, including one for a region the round never expected (a D8
	// re-send after the monitor's regions changed). Add ignores those; so must a rebuild.
	for reg := range r.Settled {
		if !slices.Contains(r.ExpectedRegions, reg) {
			delete(r.Settled, reg)
		}
	}
	a.insert(r)
	if !r.decided() && r.allSettled() {
		r.decide(ReasonAllReported)
	}
}

// Add settles an entry's region in its round (every source but WATERMARK). The round's metadata
// comes from its first entry, and only the first entry per region counts.
func (a *Assembler) Add(e Entry) Added {
	key := RoundKey{e.Result.GetMonitorId(), e.Result.GetScheduledAtMs()}
	r, ok := a.rounds[key]
	added := Added{}
	if !ok {
		r = &Round{
			Key:             key,
			ExpectedRegions: slices.Clone(e.ExpectedRegions),
			Quorum:          e.Quorum,
			DispatchedAtMs:  e.DispatchedAtMs,
			DeadlineMs:      e.DeadlineMs,
		}
		a.insert(r)
		added.New = true
	}
	added.Round = r
	added.Late = e.ReceivedAtMs > r.DeadlineMs
	region := e.Result.GetRegion()
	if _, done := r.Settled[region]; done || r.decided() || !slices.Contains(r.ExpectedRegions, region) {
		return added
	}
	v := Vote{Region: region, OK: e.Result.GetOk(), ErrorClass: e.Result.GetErrorClass()}
	if t := e.Result.GetTimings(); t != nil && t.TotalMs != nil {
		ms := t.GetTotalMs()
		v.TotalMs = &ms
	}
	v.Eligible = votes(e.Source) && !added.Late && !e.Unhealthy
	v.Cert = certOf(e.Result)
	r.Settled[region] = v
	r.UnjudgedAtMs = unjudgedDeadline(e.Source, e.Result.GetStartedAtMs(), key.ScheduledAtMs)
	if e.ReceivedAtMs >= r.LastReceivedAtMs && e.Traceparent != "" {
		r.Traceparent = e.Traceparent
	}
	if !r.heartbeat() { // theirs is the ping's own time, hours ago when published again: no use for result_to_verdict_ms
		r.LastReceivedAtMs = max(r.LastReceivedAtMs, e.ReceivedAtMs)
	}
	if r.allSettled() {
		r.decide(ReasonAllReported)
	}
	return added
}

// Advance moves the watermark to watermarkMs (never backwards) and decides every open round whose
// deadline is before it.
func (a *Assembler) Advance(watermarkMs int64) {
	if watermarkMs <= a.watermark {
		return
	}
	a.watermark = watermarkMs
	for _, r := range a.rounds {
		if !r.decided() && r.DeadlineMs < watermarkMs {
			r.decide(ReasonDeadline)
		}
	}
}

// Watermark returns the latest watermark passed to Advance.
func (a *Assembler) Watermark() int64 { return a.watermark }

// Open reports whether the round is held (undecided, or decided but not yet taken).
func (a *Assembler) Open(k RoundKey) bool {
	_, ok := a.rounds[k]
	return ok
}

// TakeReady removes and returns decided rounds, oldest first, but never one whose monitor still has
// an earlier undecided round (spec 6.6, step 4).
func (a *Assembler) TakeReady() []*Round {
	var out []*Round
	for mon, list := range a.byMonitor {
		n := 0
		for n < len(list) && list[n].decided() {
			n++
		}
		if n == 0 {
			continue
		}
		for _, r := range list[:n] {
			delete(a.rounds, r.Key)
		}
		out = append(out, list[:n]...)
		if n == len(list) {
			delete(a.byMonitor, mon)
		} else {
			a.byMonitor[mon] = slices.Clone(list[n:])
		}
	}
	slices.SortStableFunc(out, func(x, y *Round) int {
		return cmp.Or(cmp.Compare(x.Key.ScheduledAtMs, y.Key.ScheduledAtMs), cmp.Compare(x.Key.MonitorID, y.Key.MonitorID))
	})
	return out
}
