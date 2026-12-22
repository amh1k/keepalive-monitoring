package evaluator

import (
	"context"
	"encoding/json"
	"fmt"

	"github.com/jackc/pgx/v5"
)

// Notice is payload v1 of a monitor notice (D79): an outbox row about a monitor that belongs to no
// incident. Users' webhooks get this JSON, so fields may be added but not renamed or removed.
// Shape pinned by proto/testdata/notice_payload_cert.json.
type Notice struct {
	V       int            `json:"v"`
	Event   string         `json:"event"` // CERT_EXPIRY | REGRESSION
	Monitor PayloadMonitor `json:"monitor"`
	Summary string         `json:"summary"`
	At      string         `json:"at"`    // RFC 3339
	Facts   []Fact         `json:"facts"` // at most 6
	Data    map[string]any `json:"data"`  // the same facts for programs
}

// Fact is one labelled line of a notice.
type Fact struct {
	Label string `json:"label"`
	Value string `json:"value"`
}

const maxFacts = 6

func noticeJSON(n Notice) ([]byte, error) {
	n.V = 1
	n.Facts = n.Facts[:min(len(n.Facts), maxFacts)]
	if n.Facts == nil {
		n.Facts = []Fact{}
	}
	if n.Data == nil {
		n.Data = map[string]any{}
	}
	return json.Marshal(n)
}

// queueNotice inserts one outbox row per qualifying channel, with the key keyBase:<channelId>, and
// returns the rows written. Channels qualify as in queueAlerts. Replays write nothing: the key is
// unique. A monitor deleted or paused while its round was in flight gets no notice.
func queueNotice(ctx context.Context, tx pgx.Tx, monitorID, userID, keyBase string, n Notice, traceparent string) (int, error) {
	body, err := noticeJSON(n)
	if err != nil {
		return 0, fmt.Errorf("commit: %s notice payload: %w", n.Event, err)
	}
	tag, err := tx.Exec(ctx, `
		INSERT INTO outbox (idempotency_key, user_id, channel_id, incident_id, event_type, payload, traceparent)
		SELECT $3::text || ':' || c.id, $2::uuid, c.id, NULL, $4::notify_event, $5::jsonb, $6
		FROM notification_policies p
		JOIN notification_channels c ON c.id = p.channel_id AND c.enabled
		                            AND (c.type <> 'EMAIL' OR c.verified_at IS NOT NULL)
		WHERE p.monitor_id = $1::uuid AND $4::notify_event = ANY (p.events)
		  AND EXISTS (SELECT 1 FROM monitors m WHERE m.id = $1::uuid AND m.deleted_at IS NULL AND m.paused_at IS NULL)
		ON CONFLICT (idempotency_key) DO NOTHING`,
		monitorID, userID, keyBase, n.Event, string(body), nullText(traceparent))
	if err != nil {
		return 0, fmt.Errorf("commit: queue %s notice: %w", n.Event, err)
	}
	return int(tag.RowsAffected()), nil
}
