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

	deployTimeout = 250 * time.Millisecond // one lookup
	deployBudget  = time.Second            // all lookups of one batch
)

// Deploy is a recorded deploy that may be related to an incident.
type Deploy struct {
	ID, Service, Version string
	At                   time.Time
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

// find returns the suspected deploy, or nil, and the first failure as the incident will store it.
// Its error means that the transaction itself is unusable.
func (l *deployLookup) find(ctx context.Context, tx pgx.Tx, monitorID string, firstFailure time.Time) (*Deploy, time.Time, error) {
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
	start := time.Now()
	// The limit is the server's: a context deadline would close the connection and lose the batch.
	if _, err := tx.Exec(ctx, fmt.Sprintf(`SAVEPOINT find_deploy; SET LOCAL statement_timeout = %d`,
		min(deployTimeout, l.left).Milliseconds())); err != nil {
		return nil, firstFailure, fmt.Errorf("commit: deploy savepoint: %w", err)
	}
	d, err := findDeploy(ctx, tx, monitorID, firstFailure, l.now)
	// Also after a success: the lookup only reads, and going back restores statement_timeout.
	if _, rerr := tx.Exec(ctx, `ROLLBACK TO SAVEPOINT find_deploy; RELEASE SAVEPOINT find_deploy`); rerr != nil {
		return nil, firstFailure, fmt.Errorf("commit: deploy savepoint: %w", rerr)
	}
	l.left -= time.Since(start)
	if err != nil {
		l.log.Warn("deploy lookup failed, incident opens without it", "monitor_id", monitorID, "reason", failureCode(err))
	}
	if l.left < time.Millisecond {
		l.log.Warn("deploy lookups are slow, skipped for the rest of the batch")
	}
	return d, firstFailure, nil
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
	name := d.Service
	if d.Version != "" {
		name += " " + d.Version
	}
	when := "around the same time as the first failure"
	switch after := d.At.Sub(firstFailure); {
	case after < 0:
		when = outageLength(d.At, firstFailure) + " before the first failure"
	case after > deployAround: // a high failure threshold, or an incident opened late
		when = outageLength(firstFailure, d.At) + " after the first failure"
	}
	return name + " was deployed " + when + " and may be related."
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
