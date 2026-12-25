package evaluator

import (
	"context"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
)

// The accuracy_kind values.
const (
	kindDetection    = "DETECTION"
	kindRecovery     = "RECOVERY"
	kindMissedOutage = "MISSED_OUTAGE"
	kindFalseAlert   = "FALSE_ALERT"
	kindHeldBack     = "HELD_BACK"
)

const (
	// accuracyTail is one check interval of a demo monitor: a round sent before a click may
	// report this long after it.
	accuracyTail = 60 * time.Second
	// minMissedOutage is the shortest outage that must open an incident (D101).
	minMissedOutage = 5 * time.Minute
	// accuracyLookBack is how far back the job looks for clicks and failed rounds.
	accuracyLookBack = 48 * time.Hour
)

// TruthChange is one chaos_truth row: the demo target's mode from At on.
type TruthChange struct {
	At   time.Time
	Mode string
}

// DemoIncident is an incident of a demo's chaos-target monitor.
type DemoIncident struct {
	ID         string
	OpenedAt   time.Time
	ResolvedAt *time.Time
}

// DemoRun is everything known about one demo session.
type DemoRun struct {
	SessionID, MonitorID string
	JudgedUntil          time.Time      // monitor_state.last_round_at; zero when there is none
	Changes              []TruthChange  // oldest first, the whole session
	Incidents            []DemoIncident // of the chaos-target monitor, oldest first
	FailedRoundAt        []time.Time    // rounds with failures > 0
}

// Measurement is one accuracy_measurements row.
type Measurement struct {
	Kind, SessionID, MonitorID string
	TruthAt                    time.Time
	ObservedAt                 *time.Time
	IncidentID                 *string
}

// period is a stretch of time with one truth. end is zero while it still runs.
type period struct{ start, end time.Time }

func (p period) ended() bool { return !p.end.IsZero() }

// has reports whether at lies in the period, or up to tail after its end.
func (p period) has(at time.Time, tail time.Duration) bool {
	if at.Before(p.start) {
		return false
	}
	if tail == 0 {
		return !p.ended() || at.Before(p.end)
	}
	return !p.ended() || !at.After(p.end.Add(tail))
}

// overlaps reports whether the incident was open at some moment of the period.
func (p period) overlaps(in DemoIncident) bool {
	return (!p.ended() || in.OpenedAt.Before(p.end)) && (in.ResolvedAt == nil || in.ResolvedAt.After(p.start))
}

func isOutage(mode string) bool { return mode == "down_all" || mode == "tls_expired" }

func canHoldBack(mode string) bool {
	return strings.HasPrefix(mode, "down_region:") || strings.HasPrefix(mode, "flaky:")
}

// Measure is pure. excluded counts outages that ended too soon to judge, or that began while an
// earlier incident was still open.
func Measure(run DemoRun) (out []Measurement, excluded int) {
	out, ex := measure(run)
	return out, len(ex)
}

// measure is Measure, with the excluded outages themselves.
func measure(run DemoRun) (out []Measurement, excluded []period) {
	add := func(kind string, truth time.Time, observed *time.Time, incident *string) {
		out = append(out, Measurement{Kind: kind, SessionID: run.SessionID, MonitorID: run.MonitorID,
			TruthAt: truth, ObservedAt: observed, IncidentID: incident})
	}
	// "Nothing happened" is only known once a round after the period and its tail was judged.
	judged := func(p period) bool { return p.ended() && run.JudgedUntil.After(p.end.Add(accuracyTail)) }

	periods := make([]period, len(run.Changes))
	var outages []period
	for i, c := range run.Changes {
		periods[i].start = c.At
		if i+1 < len(run.Changes) {
			periods[i].end = run.Changes[i+1].At
		}
		if !isOutage(c.Mode) {
			continue
		}
		if i > 0 && isOutage(run.Changes[i-1].Mode) {
			outages[len(outages)-1].end = periods[i].end
		} else {
			outages = append(outages, periods[i])
		}
	}

	// owner[i] is the outage incident i belongs to, or -1. Where the tail of one outage reaches
	// into the next, the incident belongs to the first of them that has none yet.
	owner := make([]int, len(run.Incidents))
	first := make([]*DemoIncident, len(outages))
	for i := range run.Incidents {
		in := &run.Incidents[i]
		owner[i] = -1
		for o, p := range outages {
			if p.has(in.OpenedAt, accuracyTail) {
				owner[i] = o
				if first[o] == nil {
					first[o] = in
					break
				}
			}
		}
		if owner[i] >= 0 {
			continue
		}
		for _, p := range periods {
			if p.has(in.OpenedAt, 0) {
				add(kindFalseAlert, p.start, &in.OpenedAt, &in.ID)
			}
		}
	}

	for o, p := range outages {
		// While another incident is open no new one can open, so this outage can't be judged.
		blocked := false
		for i, in := range run.Incidents {
			blocked = blocked || owner[i] != o && p.overlaps(in)
		}
		in := first[o]
		switch {
		case !blocked && in != nil:
			add(kindDetection, p.start, &in.OpenedAt, &in.ID)
			if r := in.ResolvedAt; p.ended() && r != nil && r.After(p.end) &&
				(o+1 == len(outages) || r.Before(outages[o+1].start)) {
				add(kindRecovery, p.end, r, &in.ID)
			}
		case !judged(p):
		case blocked || p.end.Sub(p.start) < minMissedOutage:
			excluded = append(excluded, p)
		default:
			add(kindMissedOutage, p.start, nil, nil)
		}
	}

	for i, p := range periods {
		if !canHoldBack(run.Changes[i].Mode) || !judged(p) ||
			!slices.ContainsFunc(run.FailedRoundAt, func(at time.Time) bool { return p.has(at, 0) }) {
			continue
		}
		alerted := false
		for j, in := range run.Incidents {
			// A false alert just after the period may still come from its rounds.
			alerted = alerted || p.overlaps(in) || owner[j] < 0 && p.has(in.OpenedAt, accuracyTail)
		}
		if !alerted {
			add(kindHeldBack, p.start, &p.end, nil)
		}
	}
	return out, excluded
}

// LoadDemoRuns returns the demo sessions with a mode change after since whose chaos-target monitor
// is live. It reads one snapshot: ending a demo removes its incidents, and an outage must never be
// seen without them.
func (s *Store) LoadDemoRuns(ctx context.Context, since time.Time) ([]DemoRun, error) {
	runs, err := s.loadDemoRuns(ctx, since)
	if err != nil {
		return nil, fmt.Errorf("load demo runs: %w", err)
	}
	return runs, nil
}

func (s *Store) loadDemoRuns(ctx context.Context, since time.Time) ([]DemoRun, error) {
	tx, err := s.Pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback(context.WithoutCancel(ctx)) }()

	// The target ends in /t/<session> for both the normal and the expired-certificate target.
	rows, err := tx.Query(ctx, `
		SELECT s.id, m.id, st.last_round_at
		FROM chaos_sessions s
		JOIN monitors m ON m.chaos_session_id = s.id AND m.deleted_at IS NULL AND m.paused_at IS NULL
		               AND m.target LIKE '%/t/' || s.id::text
		LEFT JOIN monitor_state st ON st.monitor_id = m.id
		WHERE EXISTS (SELECT 1 FROM chaos_truth t WHERE t.session_id = s.id AND t.at > $1)`, since)
	if err != nil {
		return nil, err
	}
	var (
		runs               []DemoRun
		sessions, monitors []string
		session, monitor   string
		at                 time.Time
		until              *time.Time
	)
	bySession, byMonitor := map[string]int{}, map[string]int{}
	if _, err := pgx.ForEachRow(rows, []any{&session, &monitor, &until}, func() error {
		r := DemoRun{SessionID: session, MonitorID: monitor}
		if until != nil {
			r.JudgedUntil = *until
		}
		bySession[session], byMonitor[monitor] = len(runs), len(runs)
		runs = append(runs, r)
		sessions, monitors = append(sessions, session), append(monitors, monitor)
		return nil
	}); err != nil {
		return nil, err
	}
	if len(runs) == 0 {
		return nil, nil
	}

	var mode string
	rows, err = tx.Query(ctx, `SELECT session_id, at, mode FROM chaos_truth
		WHERE session_id = ANY ($1::text[]::uuid[]) ORDER BY session_id, at`, sessions)
	if err != nil {
		return nil, err
	}
	if _, err := pgx.ForEachRow(rows, []any{&session, &at, &mode}, func() error {
		r := &runs[bySession[session]]
		r.Changes = append(r.Changes, TruthChange{At: at, Mode: mode})
		return nil
	}); err != nil {
		return nil, err
	}

	var id string
	var resolved *time.Time
	rows, err = tx.Query(ctx, `SELECT id, monitor_id, opened_at, resolved_at FROM incidents
		WHERE monitor_id = ANY ($1::text[]::uuid[]) ORDER BY opened_at`, monitors)
	if err != nil {
		return nil, err
	}
	if _, err := pgx.ForEachRow(rows, []any{&id, &monitor, &at, &resolved}, func() error {
		in := DemoIncident{ID: id, OpenedAt: at}
		if resolved != nil {
			v := *resolved
			in.ResolvedAt = &v
		}
		r := &runs[byMonitor[monitor]]
		r.Incidents = append(r.Incidents, in)
		return nil
	}); err != nil {
		return nil, err
	}

	rows, err = tx.Query(ctx, `SELECT monitor_id, scheduled_at FROM rounds
		WHERE monitor_id = ANY ($1::text[]::uuid[]) AND scheduled_at > $2 AND failures > 0
		ORDER BY scheduled_at`, monitors, since)
	if err != nil {
		return nil, err
	}
	if _, err := pgx.ForEachRow(rows, []any{&monitor, &at}, func() error {
		r := &runs[byMonitor[monitor]]
		r.FailedRoundAt = append(r.FailedRoundAt, at)
		return nil
	}); err != nil {
		return nil, err
	}
	return runs, nil
}

// InsertMeasurements stores the measurements that aren't stored yet and returns how many were new.
func (s *Store) InsertMeasurements(ctx context.Context, ms []Measurement) (int64, error) {
	if len(ms) == 0 {
		return 0, nil
	}
	n := len(ms)
	kinds, sessions, monitors := make([]string, n), make([]string, n), make([]string, n)
	truth, observed, incidents := make([]time.Time, n), make([]*time.Time, n), make([]*string, n)
	for i, m := range ms {
		kinds[i], sessions[i], monitors[i] = m.Kind, m.SessionID, m.MonitorID
		truth[i], observed[i], incidents[i] = m.TruthAt, m.ObservedAt, m.IncidentID
	}
	tag, err := s.Pool.Exec(ctx, `
		INSERT INTO accuracy_measurements (kind, session_id, monitor_id, truth_at, observed_at, incident_id)
		SELECT k::accuracy_kind, s::uuid, m::uuid, t, o, i::uuid
		FROM unnest($1::text[], $2::text[], $3::text[], $4::timestamptz[], $5::timestamptz[], $6::text[])
		     AS x (k, s, m, t, o, i)
		ON CONFLICT ON CONSTRAINT accuracy_measurements_key DO NOTHING`,
		kinds, sessions, monitors, truth, observed, incidents)
	if err != nil {
		return 0, fmt.Errorf("insert measurements: %w", err)
	}
	return tag.RowsAffected(), nil
}

type excludedKey struct {
	session string
	startUs int64
}

// excludedCounter counts each excluded outage once, although every pass sees it again.
type excludedCounter struct {
	since time.Time                 // when this leader started
	seen  map[excludedKey]time.Time // counted outages and their end
}

func newExcludedCounter(since time.Time) *excludedCounter {
	return &excludedCounter{since: since, seen: map[excludedKey]time.Time{}}
}

// count returns how many of the outages are new. An outage that could be judged before this leader
// started was the previous leader's to count.
func (c *excludedCounter) count(session string, outages []period, cutoff time.Time) int {
	n := 0
	for _, p := range outages {
		k := excludedKey{session, p.start.UnixMicro()}
		if _, ok := c.seen[k]; ok || !p.end.After(cutoff) || !p.end.Add(accuracyTail).After(c.since) {
			continue
		}
		c.seen[k] = p.end
		n++
	}
	return n
}

// prune forgets the outages that count ignores anyway.
func (c *excludedCounter) prune(cutoff time.Time) {
	for k, end := range c.seen {
		if !end.After(cutoff) {
			delete(c.seen, k)
		}
	}
}

// accuracyLoop records the accuracy of the demo runs every Config.AccuracyEvery until ctx is done.
// It uses only the pool: states and asm belong to the goroutine that reads the stream.
func (s *Service) accuracyLoop(ctx context.Context) {
	counter := newExcludedCounter(s.cfg.Now())
	t := time.NewTicker(s.cfg.AccuracyEvery)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			if err := s.recordAccuracy(ctx, counter); err != nil && ctx.Err() == nil {
				s.log.Warn("record accuracy", "err", err)
			}
		}
	}
}

func (s *Service) recordAccuracy(ctx context.Context, counter *excludedCounter) error {
	cutoff := s.cfg.Now().Add(-accuracyLookBack)
	runs, err := s.store.LoadDemoRuns(ctx, cutoff)
	if err != nil {
		return err
	}
	byKind := map[string][]Measurement{}
	excluded := 0
	for _, run := range runs {
		ms, ex := measure(run)
		for _, m := range ms {
			byKind[m.Kind] = append(byKind[m.Kind], m)
		}
		excluded += counter.count(run.SessionID, ex, cutoff)
	}
	counter.prune(cutoff)
	s.cfg.Metrics.AccuracyExcluded(excluded)
	// One statement per kind, so the metric counts only the rows that were really new.
	for kind, ms := range byKind {
		n, err := s.store.InsertMeasurements(ctx, ms)
		if err != nil {
			return err
		}
		s.cfg.Metrics.AccuracyMeasured(kind, n)
	}
	return nil
}
