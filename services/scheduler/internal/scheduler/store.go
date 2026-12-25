package scheduler

import (
	"context"
	"encoding/json"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// Store reads monitors from Postgres as ka_scheduler.
type Store struct{ Pool *pgxpool.Pool }

// loadSQL is DATABASE.md 5.1 plus max_latency_ms (D10), limited to the types a probe checks.
const loadSQL = `
SELECT id::text, type::text, target, method, headers_enc, enc_key_id, body, expect_status, keyword,
       keyword_mode::text, follow_redirects, max_latency_ms, timeout_ms, interval_s, regions, quorum,
       config_version
FROM monitors
WHERE paused_at IS NULL AND deleted_at IS NULL AND type IN ('HTTP', 'KEYWORD', 'TCP', 'TLS')`

// LoadMonitors returns every live monitor that a probe checks: all types but HEARTBEAT.
func (s *Store) LoadMonitors(ctx context.Context) ([]Monitor, error) {
	rows, err := s.Pool.Query(ctx, loadSQL)
	if err != nil {
		return nil, fmt.Errorf("load monitors: %w", err)
	}
	ms, err := pgx.CollectRows(rows, scanMonitor)
	if err != nil {
		return nil, fmt.Errorf("load monitors: %w", err)
	}
	return ms, nil
}

// LoadMonitor returns one monitor if it is live and checked by a probe.
func (s *Store) LoadMonitor(ctx context.Context, id string) (Monitor, bool, error) {
	rows, err := s.Pool.Query(ctx, loadSQL+` AND id = $1::uuid`, id)
	if err != nil {
		return Monitor{}, false, fmt.Errorf("load monitor %s: %w", id, err)
	}
	ms, err := pgx.CollectRows(rows, scanMonitor)
	if err != nil {
		return Monitor{}, false, fmt.Errorf("load monitor %s: %w", id, err)
	}
	if len(ms) == 0 {
		return Monitor{}, false, nil
	}
	return ms[0], true, nil
}

func scanMonitor(row pgx.CollectableRow) (Monitor, error) {
	var m Monitor
	var target *string
	var expect []byte
	err := row.Scan(&m.ID, &m.Type, &target, &m.Method, &m.HeadersEnc, &m.EncKeyID, &m.Body, &expect,
		&m.Keyword, &m.KeywordMode, &m.FollowRedirects, &m.MaxLatencyMs, &m.TimeoutMs, &m.IntervalS,
		&m.Regions, &m.Quorum, &m.ConfigVersion)
	if err != nil {
		return m, err
	}
	if target != nil {
		m.Target = *target
	}
	if err := json.Unmarshal(expect, &m.ExpectStatus); err != nil {
		return m, fmt.Errorf("monitor %s: expect_status: %w", m.ID, err)
	}
	return m, nil
}

const upsertProbeSQL = `
INSERT INTO probes (id, region, version, health, last_batch_at, last_cold_start_at, updated_at)
VALUES ($1, $2, $3, $4::probe_health, $5, $6, now())
ON CONFLICT (id) DO UPDATE SET
  region             = EXCLUDED.region,
  version            = EXCLUDED.version,
  health             = EXCLUDED.health,
  last_batch_at      = EXCLUDED.last_batch_at,
  last_cold_start_at = COALESCE(EXCLUDED.last_cold_start_at, probes.last_cold_start_at),
  updated_at         = now()`

// UpsertProbes writes one probes row per probe (D33).
func (s *Store) UpsertProbes(ctx context.Context, rows []ProbeRow) error {
	b := &pgx.Batch{}
	for _, r := range rows {
		health := "HEALTHY"
		if !r.Healthy {
			health = "UNHEALTHY"
		}
		b.Queue(upsertProbeSQL, r.ID, r.Region, r.Version, health, r.LastBatchAt, r.LastColdStartAt)
	}
	if err := s.Pool.SendBatch(ctx, b).Close(); err != nil {
		return fmt.Errorf("upsert probes: %w", err)
	}
	return nil
}

// InsertSystemEvents writes fleet state changes (D33).
func (s *Store) InsertSystemEvents(ctx context.Context, evs []SystemEvent) error {
	b := &pgx.Batch{}
	for _, e := range evs {
		data := e.Data
		if data == nil {
			data = map[string]any{}
		}
		b.Queue(`INSERT INTO system_events (at, kind, region, data) VALUES ($1, $2, $3, $4)`, e.At, e.Kind, e.Region, data)
	}
	if err := s.Pool.SendBatch(ctx, b).Close(); err != nil {
		return fmt.Errorf("insert system events: %w", err)
	}
	return nil
}

// loadHeartbeatsSQL reads the cron jobs of live monitors. Each has a period or a cron
// expression.
const loadHeartbeatsSQL = `
SELECT h.monitor_id::text, coalesce(h.period_s, 0), coalesce(h.cron_expr, ''), h.timezone, h.grace_s, h.armed_at, h.last_ping_at,
       coalesce(h.last_ping_ok, true), h.last_run_ms, h.published_ping_at, h.processed_ping_at,
       h.failed_ping_at, h.failed_run_ms, h.unjudged_at
FROM heartbeats h
JOIN monitors m ON m.id = h.monitor_id
WHERE m.paused_at IS NULL AND m.deleted_at IS NULL`

// maxPingsPerPoll bounds one poll; the rest follow with the next one.
const maxPingsPerPoll = 1000

func scanHeartbeat(row pgx.CollectableRow) (Heartbeat, error) {
	var h Heartbeat
	err := row.Scan(&h.MonitorID, &h.PeriodS, &h.CronExpr, &h.Timezone, &h.GraceS, &h.ArmedAt, &h.LastPingAt,
		&h.LastPingOK, &h.LastRunMs, &h.PublishedAt, &h.ProcessedAt,
		&h.FailedAt, &h.FailedRunMs, &h.UnjudgedAt)
	return h, err
}

func (s *Store) heartbeats(ctx context.Context, sql string, args ...any) ([]Heartbeat, error) {
	rows, err := s.Pool.Query(ctx, sql, args...)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, scanHeartbeat)
}

// LoadHeartbeats returns the cron job of every live HEARTBEAT monitor.
func (s *Store) LoadHeartbeats(ctx context.Context) ([]Heartbeat, error) {
	hs, err := s.heartbeats(ctx, loadHeartbeatsSQL)
	if err != nil {
		return nil, fmt.Errorf("load heartbeats: %w", err)
	}
	return hs, nil
}

// LoadHeartbeat returns one cron job if its monitor is live.
func (s *Store) LoadHeartbeat(ctx context.Context, id string) (Heartbeat, bool, error) {
	hs, err := s.heartbeats(ctx, loadHeartbeatsSQL+` AND h.monitor_id = $1::uuid`, id)
	if err != nil {
		return Heartbeat{}, false, fmt.Errorf("load heartbeat %s: %w", id, err)
	}
	if len(hs) == 0 {
		return Heartbeat{}, false, nil
	}
	return hs[0], true, nil
}

// UnpublishedPings returns the live cron jobs whose last ping isn't published, oldest ping first.
// The extra condition is heartbeats_unpublished_idx's, so an idle poll reads an empty index.
func (s *Store) UnpublishedPings(ctx context.Context) ([]Heartbeat, error) {
	hs, err := s.heartbeats(ctx, loadHeartbeatsSQL+`
  AND h.last_ping_at > coalesce(h.published_ping_at, '-infinity')
ORDER BY h.last_ping_at, h.monitor_id LIMIT $1`, maxPingsPerPoll)
	if err != nil {
		return nil, fmt.Errorf("unpublished pings: %w", err)
	}
	return hs, nil
}

// MarkPublished records the pings handed to the publisher, by monitor id. It never moves a row back.
func (s *Store) MarkPublished(ctx context.Context, pings map[string]time.Time) error {
	ids, ats := make([]string, 0, len(pings)), make([]time.Time, 0, len(pings))
	for id, at := range pings {
		ids, ats = append(ids, id), append(ats, at)
	}
	_, err := s.Pool.Exec(ctx, `
UPDATE heartbeats h SET published_ping_at = v.at
FROM unnest($1::uuid[], $2::timestamptz[]) AS v(id, at)
WHERE h.monitor_id = v.id AND v.at > coalesce(h.published_ping_at, '-infinity')`, ids, ats)
	if err != nil {
		return fmt.Errorf("mark pings published: %w", err)
	}
	return nil
}

// RewindPublished makes the pings the evaluator hasn't confirmed after 2 minutes unpublished again
// (D103): their entries may have died with a leader or with Redis.
func (s *Store) RewindPublished(ctx context.Context) (int64, error) {
	tag, err := s.Pool.Exec(ctx, `
UPDATE heartbeats SET published_ping_at = processed_ping_at
WHERE published_ping_at > coalesce(processed_ping_at, '-infinity') AND published_ping_at < now() - INTERVAL '2 minutes'`)
	if err != nil {
		return 0, fmt.Errorf("rewind published pings: %w", err)
	}
	return tag.RowsAffected(), nil
}

// MarkUnjudged records that h's deadline wasn't judged and will be looked at again. It reports false
// and stores nothing when the row was pinged or re-armed since h was read.
func (s *Store) MarkUnjudged(ctx context.Context, h Heartbeat, deadline time.Time) (bool, error) {
	tag, err := s.Pool.Exec(ctx, `
UPDATE heartbeats SET unjudged_at = $4
WHERE monitor_id = $1::uuid AND armed_at = $2 AND last_ping_at = $3`, h.MonitorID, h.ArmedAt, h.LastPingAt, deadline)
	if err != nil {
		return false, fmt.Errorf("mark heartbeat %s unjudged: %w", h.MonitorID, err)
	}
	return tag.RowsAffected() == 1, nil
}

// SetNextDue stores when each monitor's next ping is expected, or why its schedule can't be used. Rows
// that already hold the values are not written, nor are rows that were re-armed since they were read:
// the answer belongs to the schedule before the change.
func (s *Store) SetNextDue(ctx context.Context, due map[string]NextDue) error {
	n := len(due)
	ids, ats, problems, armed := make([]string, 0, n), make([]*time.Time, 0, n), make([]*string, 0, n), make([]time.Time, 0, n)
	for id, d := range due {
		var at *time.Time
		var problem *string
		if !d.At.IsZero() {
			at = &d.At
		}
		if d.Error != "" {
			problem = &d.Error
		}
		ids, ats, problems, armed = append(ids, id), append(ats, at), append(problems, problem), append(armed, d.ArmedAt)
	}
	_, err := s.Pool.Exec(ctx, `
UPDATE heartbeats h SET next_due_at = v.due, schedule_error = v.problem
FROM unnest($1::uuid[], $2::timestamptz[], $3::text[], $4::timestamptz[]) AS v(id, due, problem, armed)
WHERE h.monitor_id = v.id AND h.armed_at = v.armed
  AND (h.next_due_at, h.schedule_error) IS DISTINCT FROM (v.due, v.problem)`, ids, ats, problems, armed)
	if err != nil {
		return fmt.Errorf("set next due: %w", err)
	}
	return nil
}
