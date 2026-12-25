package evaluator

import (
	"context"
	"encoding/json"
	"fmt"
	"net/url"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
)

// PayloadMonitor is the monitor part of an alert payload. Host is the target's host only (D50).
type PayloadMonitor struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	Host string `json:"host"`
}

// AlertPayload is payload v1 of an incident outbox row (D50); the notifier can't read monitors,
// so it carries everything a message needs. A cron job has host "" and the one
// region "hb". Shape pinned by proto/testdata/alert_payload_*.json.
type AlertPayload struct {
	V               int            `json:"v"`
	Event           string         `json:"event"`
	IncidentID      string         `json:"incidentId"`
	Monitor         PayloadMonitor `json:"monitor"`
	ErrorClass      *string        `json:"errorClass"`
	FailingRegions  []string       `json:"failingRegions"`
	ExpectedRegions []string       `json:"expectedRegions"`
	Summary         string         `json:"summary"`
	FirstFailureAt  time.Time      `json:"firstFailureAt"`
	OpenedAt        time.Time      `json:"openedAt"`
	ResolvedAt      *time.Time     `json:"resolvedAt"`
}

// hostOf returns the lowercased host of a monitor target, never its port, path or query (D50).
// A target without a scheme (a TCP "host:port") is read as a host.
func hostOf(target string) string {
	t := strings.TrimSpace(target)
	if t == "" {
		return ""
	}
	if !strings.Contains(t, "://") {
		t = "//" + t
	}
	u, err := url.Parse(t)
	if err != nil {
		return ""
	}
	return strings.ToLower(u.Hostname())
}

// payloadJSON marshals p with UTC timestamps and never-null region lists.
func payloadJSON(p AlertPayload) ([]byte, error) {
	p.V = 1
	p.FirstFailureAt, p.OpenedAt = p.FirstFailureAt.UTC(), p.OpenedAt.UTC()
	if p.ResolvedAt != nil {
		r := p.ResolvedAt.UTC()
		p.ResolvedAt = &r
	}
	if p.FailingRegions == nil {
		p.FailingRegions = []string{}
	}
	if p.ExpectedRegions == nil {
		p.ExpectedRegions = []string{}
	}
	return json.Marshal(p)
}

// queueAlerts inserts one outbox row per qualifying channel and one ALERT_QUEUED event per row;
// returns the rows written (D49). Replays write nothing: the key is unique.
func queueAlerts(ctx context.Context, tx pgx.Tx, monitorID, userID, incidentID, event string, p AlertPayload, traceparent string) (int, error) {
	body, err := payloadJSON(p)
	if err != nil {
		return 0, fmt.Errorf("commit: alert payload: %w", err)
	}
	tag, err := tx.Exec(ctx, `
		WITH q AS (
		  INSERT INTO outbox (idempotency_key, user_id, channel_id, incident_id, event_type, payload, traceparent)
		  SELECT 'inc:' || $3::text || ':' || $4 || ':0:' || c.id, $2::uuid, c.id, $3::uuid, $4::notify_event, $5::jsonb, $6
		  FROM notification_policies p
		  JOIN notification_channels c ON c.id = p.channel_id AND c.enabled
		                              AND (c.type <> 'EMAIL' OR c.verified_at IS NOT NULL)
		  WHERE p.monitor_id = $1::uuid AND $4::notify_event = ANY (p.events)
		  ON CONFLICT (idempotency_key) DO NOTHING
		  RETURNING id, channel_id
		)
		INSERT INTO incident_events (incident_id, kind, data)
		SELECT $3::uuid, 'ALERT_QUEUED', jsonb_build_object('outbox_id', q.id, 'channel_id', q.channel_id, 'event', $4)
		FROM q`, monitorID, userID, incidentID, event, string(body), nullText(traceparent))
	if err != nil {
		return 0, fmt.Errorf("commit: queue %s alerts: %w", event, err)
	}
	return int(tag.RowsAffected()), nil
}
