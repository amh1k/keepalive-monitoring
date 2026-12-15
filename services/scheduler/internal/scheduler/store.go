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
