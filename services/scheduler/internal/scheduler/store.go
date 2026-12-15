package scheduler

import (
	"context"
	"encoding/json"
	"fmt"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// Store reads monitors from Postgres as ka_scheduler.
type Store struct{ Pool *pgxpool.Pool }

// loadSQL is DATABASE.md 5.1 plus max_latency_ms (D10), limited to the types M2 checks.
const loadSQL = `
SELECT id::text, type::text, target, method, headers_enc, enc_key_id, body, expect_status, keyword,
       keyword_mode::text, follow_redirects, max_latency_ms, timeout_ms, interval_s, regions, quorum,
       config_version
FROM monitors
WHERE paused_at IS NULL AND deleted_at IS NULL AND type IN ('HTTP', 'KEYWORD')`

// LoadMonitors returns every live HTTP and KEYWORD monitor.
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

// LoadMonitor returns one monitor if it is live, HTTP or KEYWORD.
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
