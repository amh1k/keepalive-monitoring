package evaluator

import (
	"cmp"
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/amh1k/keepalive-monitoring/pkg/pipeline"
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

// slowCity is what a slowdown notice says about one city.
type slowCity struct {
	Region string `json:"region"`
	City   string `json:"city"`
	Before int32  `json:"beforeMs"`
	After  int32  `json:"afterMs"`
}

// queueRegressionNotices queues at most one notice per monitor for the slowdowns this commit inserted,
// and none within 6 hours of the last one. It returns the outbox rows written.
//
// Fewer than two cities among the new rows never make a message. That covers a monitor with one city,
// and a third city that joins a slowdown the first two reported.
func queueRegressionNotices(ctx context.Context, tx pgx.Tx, inserted []slowdown, fresh []StoredResult, now time.Time) (int, error) {
	queued := 0
	for _, rows := range byMonitor(inserted) {
		cities, since := slowCities(rows)
		if len(cities) < 2 {
			continue
		}
		mon, user := rows[0].MonitorID, rows[0].UserID
		due, err := regressionNoticeDue(ctx, tx, mon, user)
		if err != nil {
			return 0, err
		}
		if !due {
			continue
		}
		traceparent := ""
		for _, sr := range fresh {
			if sr.Entry.Result.GetMonitorId() == mon {
				traceparent = sr.Entry.Traceparent
			}
		}
		if !pipeline.ValidTraceparent(traceparent) {
			traceparent = pipeline.NewTraceparent()
		}
		n, err := queueNotice(ctx, tx, mon, user, fmt.Sprintf("reg:%s:%d", mon, since),
			regressionNotice(rows[0], cities, time.UnixMilli(since), now), traceparent)
		if err != nil {
			return 0, err
		}
		queued += n
	}
	return queued, nil
}

// regressionNoticeDue reports whether a channel wants the monitor's slowdowns and none was sent in the
// last 6 hours. No index fits the second part, which reads the outbox (7 days of rows), so the first
// part keeps it from running for the monitors that never send one.
func regressionNoticeDue(ctx context.Context, tx pgx.Tx, monitorID, userID string) (bool, error) {
	var wanted, due bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS (
		SELECT 1 FROM notification_policies WHERE monitor_id = $1::uuid AND 'REGRESSION' = ANY (events))`, monitorID).Scan(&wanted); err != nil {
		return false, fmt.Errorf("commit: REGRESSION policies: %w", err)
	}
	if !wanted {
		return false, nil
	}
	if err := tx.QueryRow(ctx, `SELECT NOT EXISTS (
		SELECT 1 FROM outbox WHERE user_id = $1::uuid AND event_type = 'REGRESSION' AND payload->'monitor'->>'id' = $2::text
		AND created_at > now() - INTERVAL '6 hours')`, userID, monitorID).Scan(&due); err != nil {
		return false, fmt.Errorf("commit: last REGRESSION notice: %w", err)
	}
	return due, nil
}

// slowCities returns one entry per city, by region code, and the earliest changepoint: the slowdown
// began when the first city left its usual level, and the choice doesn't depend on the order of the
// rows. A city with two rows went from the first one's level to the last one's.
func slowCities(rows []slowdown) (cities []slowCity, since int64) {
	rows = slices.Clone(rows)
	slices.SortFunc(rows, func(x, y slowdown) int {
		return cmp.Or(cmp.Compare(x.ChangepointMs, y.ChangepointMs), strings.Compare(x.Region, y.Region))
	})
	for _, r := range rows {
		if i := slices.IndexFunc(cities, func(c slowCity) bool { return c.Region == r.Region }); i >= 0 {
			cities[i].After = r.AfterMs
			continue
		}
		cities = append(cities, slowCity{r.Region, cityName(r.Region), r.BeforeMs, r.AfterMs})
	}
	slices.SortFunc(cities, func(x, y slowCity) int { return strings.Compare(x.Region, y.Region) })
	return cities, rows[0].ChangepointMs
}

const isoMs = "2006-01-02T15:04:05.000Z07:00" // as the API writes times

// regressionNotice words a slowdown. s is any of the monitor's rows: they share monitor and deploy.
func regressionNotice(s slowdown, cities []slowCity, since, now time.Time) Notice {
	names := make([]string, len(cities))
	for i, c := range cities {
		names[i] = c.City
	}
	summary := fmt.Sprintf("Slower since %s: %s.", timeOn(since, now),
		perCity(cities, true, func(c slowCity) string { return fmt.Sprintf("%d → %d ms", c.Before, c.After) }))
	facts := []Fact{
		{"Usual", perCity(cities, false, func(c slowCity) string { return fmt.Sprintf("%d ms", c.Before) })},
		{"Now", perCity(cities, false, func(c slowCity) string { return fmt.Sprintf("%d ms", c.After) })},
		{"Cities", joinNames(names)},
		{"Since", since.UTC().Format("2 January 2006 at 15:04 UTC")},
	}
	var deploy any
	if d := s.Deploy; d != nil {
		when := "before the slowdown was found"
		if !s.FirstSlow.IsZero() {
			when = outageLength(d.At, s.FirstSlow) + " before the first slow check"
		}
		summary += " " + d.name() + " was deployed " + when + " and may be related."
		facts = append(facts, Fact{"Deploy", d.name() + ", " + timeOn(d.At, now)})
		deploy = map[string]any{"service": d.Service, "version": d.Version, "deployedAt": d.At.UTC().Format(isoMs)}
	}
	return Notice{
		Event:   "REGRESSION",
		Monitor: PayloadMonitor{ID: s.MonitorID, Name: s.Config.Name, Host: hostOf(s.Config.Target)},
		Summary: summary,
		At:      now.UTC().Format(time.RFC3339),
		Facts:   facts,
		Data:    map[string]any{"changepointAt": since.UTC().Format(isoMs), "cities": cities, "deploy": deploy},
	}
}

// perCity writes each city's value, once for the cities that share it: "90 ms in Frankfurt, 300 ms in
// Virginia and Singapore". Without always, a value that all share stands alone.
func perCity(cities []slowCity, always bool, value func(slowCity) string) string {
	var values []string
	names := map[string][]string{}
	for _, c := range cities {
		v := value(c)
		if names[v] == nil {
			values = append(values, v)
		}
		names[v] = append(names[v], c.City)
	}
	if len(values) == 1 && !always {
		return values[0]
	}
	for i, v := range values {
		values[i] = v + " in " + joinNames(names[v])
	}
	return strings.Join(values, ", ")
}

// timeOn is the clock time, with the date when it isn't today's.
func timeOn(t, now time.Time) string {
	if t.UTC().Format(time.DateOnly) == now.UTC().Format(time.DateOnly) {
		return clock(t)
	}
	return t.UTC().Format("2 January at 15:04 UTC")
}

// cityName is the name the web app shows for a region (components/regions.ts).
func cityName(region string) string {
	switch region {
	case "fra":
		return "Frankfurt"
	case "iad":
		return "Virginia"
	case "sin":
		return "Singapore"
	}
	return strings.ToUpper(region)
}

// joinNames writes "Frankfurt, Virginia and Singapore".
func joinNames(names []string) string {
	if len(names) < 2 {
		return strings.Join(names, "")
	}
	return strings.Join(names[:len(names)-1], ", ") + " and " + names[len(names)-1]
}
