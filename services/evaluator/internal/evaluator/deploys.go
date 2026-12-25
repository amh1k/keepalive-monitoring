package evaluator

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"time"
	"unicode"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

const (
	deployWindow = 15 * time.Minute // how long before the first failure a deploy may be
	deployAround = 5 * time.Minute  // up to this long after it is "around the same time"

	deployTimeout = 250 * time.Millisecond // one statement of a lookup
	deployBudget  = time.Second            // all lookups of one batch
)

// Deploy is a recorded deploy that may be related to an incident or a slowdown.
type Deploy struct {
	ID, Service, Version string
	At                   time.Time
}

func (d Deploy) name() string {
	if d.Version == "" {
		return d.Service
	}
	return d.Service + " " + d.Version
}

// findDeploy returns the newest deploy of a service linked to the monitor in
// [firstFailure-15min, openedAt], or nil. The links have no owner column, so the monitor's owner
// decides whose deploys count. deploys_user_service_time_idx serves the query.
func findDeploy(ctx context.Context, tx pgx.Tx, monitorID string, firstFailure, openedAt time.Time) (*Deploy, error) {
	var d Deploy
	// Not as a cached statement: one that failed stays invalid in pgx until the transaction ends.
	err := tx.QueryRow(ctx, `
		SELECT d.id::text, d.service, d.version, d.deployed_at
		FROM monitors m
		JOIN monitor_deploy_links l ON l.monitor_id = m.id
		JOIN deploys d ON d.user_id = m.user_id AND d.service = l.service
		WHERE m.id = $1::uuid AND d.deployed_at BETWEEN $2::timestamptz AND $3::timestamptz
		ORDER BY d.deployed_at DESC, d.id DESC
		LIMIT 1`, pgx.QueryExecModeExec, monitorID, firstFailure.Add(-deployWindow), openedAt).
		Scan(&d.ID, &d.Service, &d.Version, &d.At)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("find deploy: %w", err)
	}
	d.Service, d.Version = oneLine(d.Service), oneLine(d.Version)
	return &d, nil
}

// oneLine removes control and invisible formatting characters: these texts come from users' CI.
// Escaping for a channel's markup is the senders' job.
func oneLine(s string) string {
	s = strings.Map(func(r rune) rune {
		switch {
		case unicode.IsSpace(r):
			return ' '
		case unicode.IsControl(r), unicode.Is(unicode.Cf, r):
			return -1
		}
		return r
	}, strings.ToValidUTF8(s, ""))
	return strings.Join(strings.Fields(s), " ")
}

// deployLookup finds the suspected deploys of one batch. A lookup that fails or takes too long is
// logged and changes nothing else.
type deployLookup struct {
	log  *slog.Logger
	left time.Duration // what remains of deployBudget
	now  time.Time     // the transaction's now(), which opened_at will be
}

func newDeployLookup(log *slog.Logger) *deployLookup {
	if log == nil {
		log = slog.Default()
	}
	return &deployLookup{log: log, left: deployBudget}
}

// find is findUntil without a limit.
func (l *deployLookup) find(ctx context.Context, tx pgx.Tx, monitorID string, firstFailure time.Time) (*Deploy, time.Time, error) {
	return l.findUntil(ctx, tx, monitorID, firstFailure, time.Time{})
}

// findUntil returns the suspected deploy, or nil, and the first failure as the incident will store it.
// Deploys after until don't count, unless it is zero: a run that is reported late was missed before them.
// Its error means that the transaction itself is unusable.
func (l *deployLookup) findUntil(ctx context.Context, tx pgx.Tx, monitorID string, firstFailure, until time.Time) (*Deploy, time.Time, error) {
	if l.left < time.Millisecond { // a statement_timeout of 0 would mean no limit
		return nil, firstFailure, nil
	}
	if l.now.IsZero() {
		if err := tx.QueryRow(ctx, `SELECT now()`).Scan(&l.now); err != nil {
			return nil, firstFailure, fmt.Errorf("commit: transaction time: %w", err)
		}
	}
	if firstFailure.After(l.now) {
		firstFailure = l.now
	}
	if until.IsZero() || until.After(l.now) {
		until = l.now
	}
	d, err := l.guarded(ctx, tx, monitorID, "deploy lookup failed, incident opens without it", func() (*Deploy, error) {
		return findDeploy(ctx, tx, monitorID, firstFailure, until)
	})
	return d, firstFailure, err
}

// findForSlowdown returns the suspected deploy of one monitor's confirmed rows, or nil, and when the
// first slow check started (zero when unknown). The changepoint is the last normal check, so the deploy
// that made it slow usually came after it: the window goes on to the first slow check, or to the
// detection when that isn't known. Its error means that the transaction itself is unusable.
func (l *deployLookup) findForSlowdown(ctx context.Context, tx pgx.Tx, rows []slowdown) (*Deploy, time.Time, error) {
	if l.left < time.Millisecond {
		return nil, time.Time{}, nil
	}
	var firstSlow time.Time
	d, err := l.guarded(ctx, tx, rows[0].MonitorID, "deploy lookup failed, slowdown is stored without it", func() (*Deploy, error) {
		from, until := rows[0].ChangepointMs, rows[0].DetectedMs
		for _, r := range rows {
			from, until = min(from, r.ChangepointMs), min(until, r.DetectedMs)
		}
		var err error
		if firstSlow, err = firstSlowCheck(ctx, tx, rows); err != nil {
			return nil, err
		}
		end := firstSlow
		if end.IsZero() {
			end = time.UnixMilli(until)
		}
		return findDeploy(ctx, tx, rows[0].MonitorID, time.UnixMilli(from), end)
	})
	return d, firstSlow, err
}

// firstSlowCheck returns when the first check after the changepoints started that was nearer to the new
// level than to the old one; zero when there is none. A run can begin with a few normal checks.
func firstSlowCheck(ctx context.Context, tx pgx.Tx, rows []slowdown) (time.Time, error) {
	n := len(rows)
	region, changed, detected, slow := make([]string, n), make([]time.Time, n), make([]time.Time, n), make([]int32, n)
	from, to := rows[0].ChangepointMs, rows[0].DetectedMs
	for i, r := range rows {
		region[i], changed[i], detected[i] = r.Region, time.UnixMilli(r.ChangepointMs), time.UnixMilli(r.DetectedMs)
		slow[i] = r.BeforeMs + (r.AfterMs-r.BeforeMs)/2
		from, to = min(from, r.ChangepointMs), max(to, r.DetectedMs)
	}
	var at *time.Time
	// $6 and $7 repeat the range as plain values, so that only its chunks are read.
	err := tx.QueryRow(ctx, `
		SELECT min(c.started_at)
		FROM check_results c
		JOIN unnest($2::text[], $3::timestamptz[], $4::timestamptz[], $5::int4[]) AS u(region, changed, detected, slow)
		  ON c.region = u.region AND c.scheduled_at > u.changed AND c.scheduled_at <= u.detected AND c.total_ms >= u.slow
		WHERE c.monitor_id = $1::uuid AND c.scheduled_at > $6::timestamptz AND c.scheduled_at <= $7::timestamptz
		  AND c.ok AND NOT c.late AND NOT c.probe_unhealthy`,
		pgx.QueryExecModeExec, rows[0].MonitorID, region, changed, detected, slow, time.UnixMilli(from), time.UnixMilli(to)).Scan(&at)
	if err != nil {
		return time.Time{}, fmt.Errorf("first slow check: %w", err)
	}
	if at == nil {
		return time.Time{}, nil
	}
	return *at, nil
}

// guarded runs a lookup in a savepoint and logs its failure as msg. Its error means that the
// transaction itself is unusable.
func (l *deployLookup) guarded(ctx context.Context, tx pgx.Tx, monitorID, msg string, lookup func() (*Deploy, error)) (*Deploy, error) {
	start := time.Now()
	// The limit is the server's: a context deadline would close the connection and lose the batch.
	if _, err := tx.Exec(ctx, fmt.Sprintf(`SAVEPOINT find_deploy; SET LOCAL statement_timeout = %d`,
		min(deployTimeout, l.left).Milliseconds())); err != nil {
		return nil, fmt.Errorf("commit: deploy savepoint: %w", err)
	}
	d, err := lookup()
	// Also after a success: the lookup only reads, and going back restores statement_timeout.
	if _, rerr := tx.Exec(ctx, `ROLLBACK TO SAVEPOINT find_deploy; RELEASE SAVEPOINT find_deploy`); rerr != nil {
		return nil, fmt.Errorf("commit: deploy savepoint: %w", rerr)
	}
	l.left -= time.Since(start)
	if err != nil {
		l.log.Warn(msg, "monitor_id", monitorID, "reason", failureCode(err))
	}
	if l.left < time.Millisecond {
		l.log.Warn("deploy lookups are slow, skipped for the rest of the batch")
	}
	return d, nil
}

// failureCode names an error without its message, which can quote a row's values.
func failureCode(err error) string {
	if pgErr, ok := errors.AsType[*pgconn.PgError](err); ok {
		return "SQLSTATE " + pgErr.Code
	}
	for next := errors.Unwrap(err); next != nil; next = errors.Unwrap(err) {
		err = next
	}
	return fmt.Sprintf("%T", err)
}

// DeploySentence says when the deploy was, compared with the first failure (D95).
func DeploySentence(d Deploy, firstFailure time.Time) string {
	when := "around the same time as the first failure"
	switch after := d.At.Sub(firstFailure); {
	case after < 0:
		when = outageLength(d.At, firstFailure) + " before the first failure"
	case after > deployAround: // a high failure threshold, or an incident opened late
		when = outageLength(firstFailure, d.At) + " after the first failure"
	}
	return d.name() + " was deployed " + when + " and may be related."
}

// withDeploy appends the deploy to a diagnosis. When they don't fit in maxSummary the version is
// shortened, then left out; the diagnosis stays whole.
func withDeploy(diagnosis string, d Deploy, firstFailure time.Time) string {
	const cut = "…"
	s := diagnosis + " " + DeploySentence(d, firstFailure)
	over := len(s) - maxSummary
	if over <= 0 {
		return s
	}
	if keep := len(d.Version) - over - len(cut); keep > 0 {
		d.Version = truncate(d.Version, keep) + cut
	} else {
		d.Version = ""
	}
	if s = diagnosis + " " + DeploySentence(d, firstFailure); len(s) > maxSummary {
		return diagnosis
	}
	return s
}

// addDeployEvent records the suspected deploy in the timeline of an incident opened in tx.
func addDeployEvent(ctx context.Context, tx pgx.Tx, incidentID string, d Deploy) error {
	data, _ := json.Marshal(map[string]any{"deploy_id": d.ID, "service": d.Service, "version": d.Version, "deployed_at": d.At.UTC()})
	if _, err := tx.Exec(ctx, `INSERT INTO incident_events (incident_id, kind, data) VALUES ($1::text::uuid, 'DEPLOY_DETECTED', $2::jsonb)`,
		incidentID, string(data)); err != nil {
		return fmt.Errorf("commit: deploy event: %w", err)
	}
	return nil
}
