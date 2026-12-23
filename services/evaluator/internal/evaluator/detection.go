package evaluator

import (
	"cmp"
	"context"
	"fmt"
	"log/slog"
	"slices"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/amh1k/keepalive-monitoring/pkg/kapb"
)

// DetectionMode is KA_DETECTION: what the latency models may do (D98).
type DetectionMode string

const (
	DetectionOff    DetectionMode = "off"    // no models at all
	DetectionShadow DetectionMode = "shadow" // models, saved every minute, with logs and metrics; nothing a user can see
	DetectionOn     DetectionMode = "on"     // also is_anomaly, is_cold_start and regressions
)

// ParseDetection reads KA_DETECTION. Empty means off.
func ParseDetection(s string) (DetectionMode, error) {
	switch m := DetectionMode(s); m {
	case "":
		return DetectionOff, nil
	case DetectionOff, DetectionShadow, DetectionOn:
		return m, nil
	}
	return "", fmt.Errorf("%q is not off, shadow or on", s)
}

const waitingMax = 32 // candidates of one monitor that wait for a second city

// latencyState is what the leader knows about one monitor's latency. The goroutine that runs Lead
// owns it (D106). It is never changed in place: a batch works on a clone, which replaces it after
// the commit.
type latencyState struct {
	models  Models
	cold    coldWatch
	waiting []Candidate
	target  string    // targetHash that cold and waiting belong to
	changed bool      // the models differ from the saved ones
	savedAt time.Time // the last save by this leader; zero: none
}

func (s *latencyState) clone() *latencyState {
	c := *s
	c.models, c.cold, c.waiting = s.models.Clone(), s.cold.Clone(), slices.Clone(s.waiting)
	return &c
}

// slowdown is a candidate that its other cities confirmed.
type slowdown struct {
	MonitorID string
	Cities    int // how many check the monitor
	Config    MonitorConfig
	Candidate

	Deploy    *Deploy   // set by nameDeploys: may be related, the same for all rows of a monitor
	FirstSlow time.Time // set by nameDeploys; zero when unknown
	UserID    string    // set by insertRegressions: the owner it read
}

// foundCandidate is a candidate with the monitor it belongs to. Kept is false when the same hour of
// earlier days was as slow, or isn't known.
type foundCandidate struct {
	MonitorID string
	Kept      bool
	Candidate
}

// detection runs the latency models over one attempt to commit a batch.
//
// Every check is scored before the insert, because is_anomaly can only be written then. What the
// models learn is settled after it: if some of the scored checks turn out to be stored already, their
// monitors' clones are thrown away and made again without them. So a check that this commit didn't
// insert never moves a model, and in the rare batch that mixes old and new rows only the flag of a new
// row may have been judged by a model that saw an old one.
type detection struct {
	write    bool // mode "on"
	monitors []*monitorChecks

	// Known after commit.
	found     []foundCandidate
	confirmed []slowdown
	cold      []resultKey // can name rows of earlier batches
}

// monitorChecks is one monitor's part of the batch.
type monitorChecks struct {
	id     string
	cfg    MonitorConfig
	checks []countedCheck // oldest first
	live   *latencyState
	next   *latencyState

	slow  []resultKey
	found []Candidate
	cold  []resultKey
}

type countedCheck struct {
	latencyCheck
	cities int
}

// counts reports whether the models may learn from a result of a monitor they watch.
func (sr StoredResult) counts() bool {
	e := sr.Entry
	t := e.Result.GetTimings()
	return e.Source == kapb.ResultEntry_SOURCE_PROBE && e.Result.GetOk() && !sr.Late && !e.Unhealthy && t != nil && t.TotalMs != nil
}

func keyOfResult(e Entry) resultKey { return resultKey{keyOf(e), e.Result.GetRegion()} }

// newDetection scores the results that count and, in mode "on", sets their IsAnomaly. live isn't
// changed; config returns the monitors the leader knows.
func newDetection(mode DetectionMode, results []StoredResult, live map[string]*latencyState, config func(id string) (MonitorConfig, bool)) *detection {
	d := &detection{write: mode == DetectionOn}
	byID := map[string]*monitorChecks{} // nil: not watched
	index := map[resultKey]int{}
	for i, sr := range results {
		k := keyOfResult(sr.Entry)
		if _, ok := index[k]; ok { // only the first entry of a key is inserted
			continue
		}
		index[k] = i
		if !sr.counts() {
			continue
		}
		m, asked := byID[k.MonitorID]
		if !asked {
			if cfg, ok := config(k.MonitorID); ok && cfg.watchesLatency() {
				m = &monitorChecks{id: k.MonitorID, cfg: cfg, live: live[k.MonitorID]}
				if m.live == nil {
					m.live = &latencyState{models: Models{}, cold: coldWatch{}}
				}
				d.monitors = append(d.monitors, m)
			}
			byID[k.MonitorID] = m
		}
		if m == nil {
			continue
		}
		t := sr.Entry.Result.GetTimings()
		m.checks = append(m.checks, countedCheck{cities: len(sr.Entry.ExpectedRegions),
			latencyCheck: latencyCheck{Region: k.Region, AtMs: k.ScheduledAtMs, TotalMs: t.GetTotalMs(), TTFBMs: t.TtfbMs}})
	}
	for _, m := range d.monitors {
		slices.SortStableFunc(m.checks, func(x, y countedCheck) int { return cmp.Compare(x.AtMs, y.AtMs) })
		m.run()
		if d.write {
			// A check that waited to be a cold start is judged with the next one. When its row was
			// inserted by an earlier batch, is_anomaly can't be written any more, and it stays false.
			for _, k := range m.slow {
				if i, ok := index[k]; ok {
					results[i].IsAnomaly = true
				}
			}
		}
	}
	return d
}

// run makes next from live and the checks.
func (m *monitorChecks) run() {
	m.slow, m.found, m.cold = nil, nil, nil
	m.next = m.live.clone()
	p := detectParams{TargetHash: targetHash(m.cfg.Target), MaySleep: m.cfg.MaySleep, WarmFast: warmFast, WarmSlow: warmSlow}
	if m.cfg.IsDemo {
		p.WarmFast, p.WarmSlow = warmDemo, warmDemo
	}
	if len(m.checks) > 0 && m.next.target != p.TargetHash {
		m.next.target, m.next.waiting = p.TargetHash, nil
	}
	for _, c := range m.checks {
		p.Cities = c.cities
		for _, o := range m.next.cold.Step(m.next.models, c.latencyCheck, p) {
			m.next.changed = true
			k := resultKey{RoundKey{m.id, o.AtMs}, o.Region}
			if o.Cold {
				m.cold = append(m.cold, k)
			}
			if o.Slow {
				m.slow = append(m.slow, k)
			}
			if o.Candidate != nil {
				m.found = append(m.found, *o.Candidate)
			}
		}
	}
}

// commit finishes the detection inside the batch's transaction: fresh are the results it inserted.
// It returns the slowdowns written to regressions, none in shadow. A same-hour query that fails only
// drops its candidate; any other error means that the batch must fail.
func (d *detection) commit(ctx context.Context, tx pgx.Tx, fresh []StoredResult, deploys *deployLookup, log *slog.Logger) ([]slowdown, error) {
	index := make(map[resultKey]int, len(fresh))
	for i, sr := range fresh {
		index[keyOfResult(sr.Entry)] = i
	}
	hours := newHourLookup(log)
	for _, m := range d.monitors {
		scored := len(m.checks)
		m.checks = slices.DeleteFunc(m.checks, func(c countedCheck) bool {
			_, ok := index[resultKey{RoundKey{m.id, c.AtMs}, c.Region}]
			return !ok
		})
		if len(m.checks) == 0 {
			m.next, m.found, m.cold = m.live, nil, nil
			continue
		}
		if len(m.checks) < scored {
			m.run()
		}
		d.cold = append(d.cold, m.cold...)
		if err := d.confirm(ctx, tx, m, hours); err != nil {
			return nil, err
		}
	}
	if !d.write {
		return nil, nil
	}
	for _, k := range d.cold {
		if i, ok := index[k]; ok {
			fresh[i].IsColdStart = true
		}
	}
	if err := markColdStarts(ctx, tx, d.cold); err != nil {
		return nil, err
	}
	// Before the insert: the evaluator may not update these rows.
	if err := nameDeploys(ctx, tx, d.confirmed, deploys); err != nil {
		return nil, err
	}
	return insertRegressions(ctx, tx, d.confirmed)
}

// confirm decides which of the monitor's new candidates are slowdowns.
func (d *detection) confirm(ctx context.Context, tx pgx.Tx, m *monitorChecks, hours *hourLookup) error {
	last := m.checks[len(m.checks)-1]
	interval := time.Duration(m.cfg.IntervalS) * time.Second
	added := false
	for _, c := range m.found {
		kept := m.cfg.IsDemo // its history says nothing: every demo is new
		if !kept {
			var err error
			if kept, err = hours.ok(ctx, tx, m.id, c); err != nil {
				return err
			}
		}
		if kept {
			added = true
			m.next.waiting = append(m.next.waiting, c)
		}
		d.found = append(d.found, foundCandidate{m.id, kept, c})
	}
	if added {
		var confirmed []Candidate
		confirmed, m.next.waiting = Agree(m.next.waiting, interval, last.cities)
		for _, c := range confirmed {
			d.confirmed = append(d.confirmed, slowdown{MonitorID: m.id, Cities: last.cities, Config: m.cfg, Candidate: c})
		}
	}
	// Agree forgets old candidates only when a new one comes. Twice its window, because another city's
	// checks can arrive later than these.
	oldest := last.AtMs - 2*agreeIntervals*interval.Milliseconds()
	m.next.waiting = slices.DeleteFunc(m.next.waiting, func(c Candidate) bool { return c.DetectedMs < oldest })
	m.next.waiting = m.next.waiting[max(0, len(m.next.waiting)-waitingMax):]
	return nil
}

// nameDeploys sets the suspected deploy of confirmed slowdowns, one lookup per monitor.
func nameDeploys(ctx context.Context, tx pgx.Tx, found []slowdown, deploys *deployLookup) error {
	for _, rows := range byMonitor(found) {
		d, firstSlow, err := deploys.findForSlowdown(ctx, tx, rows)
		if err != nil {
			return err
		}
		for i := range rows {
			rows[i].Deploy, rows[i].FirstSlow = d, firstSlow
		}
	}
	return nil
}

// byMonitor splits slowdowns into the parts of each monitor, whose rows are next to each other.
func byMonitor(rows []slowdown) (out [][]slowdown) {
	for start, i := 0, 1; i <= len(rows); i++ {
		if i == len(rows) || rows[i].MonitorID != rows[start].MonitorID {
			out = append(out, rows[start:i])
			start = i
		}
	}
	return out
}

// keep makes the clones the live state. Only after the commit.
func (d *detection) keep(live map[string]*latencyState) {
	for _, m := range d.monitors {
		if len(m.checks) > 0 {
			live[m.id] = m.next
		}
	}
}

const (
	hourTimeout = 250 * time.Millisecond // one same-hour query
	hourBudget  = 500 * time.Millisecond // all of one batch
)

// hourLookup runs the same-hour queries of one batch, as deployLookup does for deploys: in a savepoint
// and with the server's own time limit, so that a failure costs the candidate and not the batch.
type hourLookup struct {
	log  *slog.Logger
	left time.Duration
}

func newHourLookup(log *slog.Logger) *hourLookup {
	if log == nil {
		log = slog.Default()
	}
	return &hourLookup{log: log, left: hourBudget}
}

// ok reports whether the slowdown is more than the usual speed of this hour. Its error means that
// the transaction itself is unusable.
func (l *hourLookup) ok(ctx context.Context, tx pgx.Tx, monitorID string, c Candidate) (bool, error) {
	if l.left < time.Millisecond { // a statement_timeout of 0 would mean no limit
		l.log.Warn("same-hour lookups are slow, slowdown dropped", "monitor_id", monitorID, "region", c.Region)
		return false, nil
	}
	start := time.Now()
	if _, err := tx.Exec(ctx, fmt.Sprintf(`SAVEPOINT same_hour; SET LOCAL statement_timeout = %d`,
		min(hourTimeout, l.left).Milliseconds())); err != nil {
		return false, fmt.Errorf("commit: same-hour savepoint: %w", err)
	}
	medians, err := sameHourMedians(ctx, tx, monitorID, c.Region, c.DetectedMs)
	// Also after a success: going back restores statement_timeout.
	if _, rerr := tx.Exec(ctx, `ROLLBACK TO SAVEPOINT same_hour; RELEASE SAVEPOINT same_hour`); rerr != nil {
		return false, fmt.Errorf("commit: same-hour savepoint: %w", rerr)
	}
	l.left -= time.Since(start)
	if err != nil {
		l.log.Warn("same-hour lookup failed, slowdown dropped", "monitor_id", monitorID, "region", c.Region, "reason", failureCode(err))
		return false, nil
	}
	return SameHourOK(c.AfterMs, medians), nil
}
