package evaluator

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/amh1k/keepalive-monitoring/pkg/dbtest"
	"github.com/amh1k/keepalive-monitoring/pkg/pipeline"
)

func TestNoticeGolden(t *testing.T) {
	c := Cert{NotAfter: time.Date(2027, 1, 5, 10, 12, 0, 0, time.UTC), Issuer: "R11"}
	cfg := MonitorConfig{Name: "Shop", Target: "https://example.com:8443/x?token=s"}
	n := certNotice("7a1d9c3e-2f4b-4e8a-b6c5-0d1e2f3a4b5c", cfg, c, 14, time.Date(2026, 12, 22, 10, 13, 0, 0, time.UTC))
	b, err := noticeJSON(n)
	if err != nil {
		t.Fatal(err)
	}
	var got bytes.Buffer
	if err := json.Indent(&got, b, "", "  "); err != nil {
		t.Fatal(err)
	}
	got.WriteByte('\n')
	want, err := os.ReadFile(fixtureDir + "notice_payload_cert.json")
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got.Bytes(), want) {
		t.Errorf("got %s\nwant %s", got.Bytes(), want)
	}
}

func TestNoticeLimits(t *testing.T) {
	b, err := noticeJSON(Notice{Event: "REGRESSION", Facts: make([]Fact, 9)})
	if err != nil {
		t.Fatal(err)
	}
	var n Notice
	if err := json.Unmarshal(b, &n); err != nil || n.V != 1 || len(n.Facts) != maxFacts {
		t.Fatalf("%s: %v", b, err)
	}
	b, _ = noticeJSON(Notice{Event: "REGRESSION"})
	if !bytes.Contains(b, []byte(`"facts":[],"data":{}`)) {
		t.Fatalf("empty facts and data must not be null: %s", b)
	}
}

var (
	slowSince = time.Date(2026, 12, 22, 14, 5, 0, 0, time.UTC)
	slowNow   = slowSince.Add(12 * time.Minute)
)

func slowRow(region string, changed time.Time, before, after int32) slowdown {
	return slowdown{MonitorID: "7a1d9c3e-2f4b-4e8a-b6c5-0d1e2f3a4b5c", Cities: 3,
		Config:    MonitorConfig{Name: "Shop", Target: "https://example.com:8443/x?token=s"},
		Candidate: Candidate{Region: region, ChangepointMs: changed.UnixMilli(), DetectedMs: slowNow.UnixMilli(), BeforeMs: before, AfterMs: after}}
}

func slowNotice(rows ...slowdown) Notice {
	cities, since := slowCities(rows)
	return regressionNotice(rows[0], cities, time.UnixMilli(since), slowNow)
}

// The same JSON is slowNotice in apps/api/tests/unit/notifier/receivers.ts.
const regressionGolden = `{"v":1,"event":"REGRESSION",` +
	`"monitor":{"id":"7a1d9c3e-2f4b-4e8a-b6c5-0d1e2f3a4b5c","name":"Shop","host":"example.com"},` +
	`"summary":"Slower since 14:05 UTC: 180 → 420 ms in Frankfurt and Virginia. api 1.4.2 was deployed 1 minute before the first slow check and may be related.",` +
	`"at":"2026-12-22T14:17:00Z",` +
	`"facts":[{"label":"Usual","value":"180 ms"},{"label":"Now","value":"420 ms"},{"label":"Cities","value":"Frankfurt and Virginia"},` +
	`{"label":"Since","value":"22 December 2026 at 14:05 UTC"},{"label":"Deploy","value":"api 1.4.2, 14:05 UTC"}],` +
	`"data":{"changepointAt":"2026-12-22T14:05:00.000Z",` +
	`"cities":[{"region":"fra","city":"Frankfurt","beforeMs":180,"afterMs":420},{"region":"iad","city":"Virginia","beforeMs":180,"afterMs":420}],` +
	`"deploy":{"deployedAt":"2026-12-22T14:05:30.250Z","service":"api","version":"1.4.2"}}}`

func TestRegressionNoticeGolden(t *testing.T) {
	a, b := slowRow("iad", slowSince.Add(time.Minute), 180, 420), slowRow("fra", slowSince, 180, 420)
	for _, r := range []*slowdown{&a, &b} {
		r.Deploy = &Deploy{ID: "never in the message", Service: "api", Version: "1.4.2", At: slowSince.Add(30*time.Second + 250*time.Millisecond)}
		r.FirstSlow = slowSince.Add(time.Minute)
	}
	got, err := noticeJSON(slowNotice(a, b))
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != regressionGolden {
		t.Errorf("got  %s\nwant %s", got, regressionGolden)
	}
}

func TestRegressionNoticeText(t *testing.T) {
	for name, c := range map[string]struct {
		rows       []slowdown
		summary    string
		usual, now string
	}{
		"each city has its own level": {
			[]slowdown{slowRow("sin", slowSince, 400, 900), slowRow("fra", slowSince, 90, 300), slowRow("iad", slowSince, 90, 300)},
			"Slower since 14:05 UTC: 90 → 300 ms in Frankfurt and Virginia, 400 → 900 ms in Singapore.",
			"90 ms in Frankfurt and Virginia, 400 ms in Singapore", "300 ms in Frankfurt and Virginia, 900 ms in Singapore",
		},
		"began yesterday": {
			[]slowdown{slowRow("fra", slowSince.Add(-24*time.Hour), 90, 300), slowRow("iad", slowSince, 90, 300)},
			"Slower since 21 December at 14:05 UTC: 90 → 300 ms in Frankfurt and Virginia.", "90 ms", "300 ms",
		},
		"two steps in one city, unknown region": {
			[]slowdown{slowRow("fra", slowSince.Add(5*time.Minute), 300, 900), slowRow("fra", slowSince, 90, 300), slowRow("gru", slowSince, 90, 900)},
			"Slower since 14:05 UTC: 90 → 900 ms in Frankfurt and GRU.", "90 ms", "900 ms",
		},
	} {
		n := slowNotice(c.rows...)
		if n.Summary != c.summary || n.Facts[0].Value != c.usual || n.Facts[1].Value != c.now || len(n.Facts) != 4 || n.Data["deploy"] != nil {
			t.Errorf("%s: %+v", name, n)
		}
	}
}

// --- database tests ---

// regKeys are the keys of a slowdown that began at round i.
func regKeys(mon string, i int, channels ...string) (out []string) {
	for _, c := range channels {
		out = append(out, fmt.Sprintf("reg:%s:%d:%s", mon, detAt(i), c))
	}
	return out
}

// slowRows are a slowdown of the test's monitor that began at round i.
func (d *detEnv) slowRows(i int, cities ...string) (out []slowdown) {
	for _, region := range cities {
		out = append(out, slowdown{MonitorID: d.mon, Cities: 3, Config: MonitorConfig{Name: "site", Target: "https://example.com"},
			Candidate: Candidate{Region: region, ChangepointMs: detAt(i), DetectedMs: detAt(i + 5), BeforeMs: 120, AfterMs: 1620}})
	}
	return out
}

// store inserts slowdowns and their notice in one transaction, as Commit does, and returns the rows queued.
func (d *detEnv) store(t *testing.T, rows []slowdown) (queued int) {
	t.Helper()
	ctx := context.Background()
	tx, err := d.pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	inserted, err := insertRegressions(ctx, tx, rows)
	if err != nil {
		t.Fatal(err)
	}
	if queued, err = queueRegressionNotices(ctx, tx, inserted, nil, testNow()); err != nil {
		t.Fatal(err)
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	return queued
}

func TestRegressionNotice(t *testing.T) {
	d := newDet(t, DetectionOn)
	ch1, ch2 := d.channel(t, d.user, "DISCORD", true, false), d.channel(t, d.user, "EMAIL", true, true)
	d.policy(t, d.mon, ch1, d.user, "DOWN", "REGRESSION")
	d.policy(t, d.mon, ch2, d.user, "REGRESSION")
	d.policy(t, d.mon, d.channel(t, d.user, "SLACK", true, false), d.user, "DOWN", "RECOVERED", "CERT_EXPIRY")
	d.policy(t, d.mon, d.channel(t, d.user, "WEBHOOK", false, false), d.user, "REGRESSION")
	d.rounds(t, 0, 5, 120)
	d.s.saveModels(context.Background(), saveTimeout)
	d.wantKeys(t, d.user)
	d.rounds(t, 5, 7, 1620)

	want := regKeys(d.mon, 4, ch1, ch2)
	d.wantKeys(t, d.user, want...)
	for _, r := range d.outbox(t, d.user) {
		checkPayloadShape(t, r.Payload, "notice_payload_cert.json")
		if r.Event != "REGRESSION" || r.Status != "PENDING" || r.Traceparent == nil || !pipeline.ValidTraceparent(*r.Traceparent) ||
			!strings.HasPrefix(r.Payload["summary"].(string), "Slower since ") || !strings.HasSuffix(r.Payload["summary"].(string), " in Frankfurt, Virginia and Singapore.") {
			t.Fatalf("row %+v", r)
		}
	}
	if n := d.count(t, `SELECT count(*) FROM incidents WHERE monitor_id = $1`, d.mon); n != 0 {
		t.Fatal("a slowdown opened an incident")
	}

	// A new leader with the last saved models gets the same entries again.
	d.restart(t, DetectionOn)
	d.rounds(t, 5, 7, 1620)
	d.wantKeys(t, d.user, want...)

	// Another slowdown within 6 hours is stored without a message, by the database's own clock.
	if n := d.store(t, d.slowRows(20, "fra", "iad")); n != 0 || d.regressions(t) != 5 {
		t.Fatalf("%d messages and %d rows, want 0 and 5", n, d.regressions(t))
	}
	d.exec(t, `UPDATE outbox SET created_at = now() - INTERVAL '5 hours 59 minutes' WHERE user_id = $1`, d.user)
	if n := d.store(t, d.slowRows(21, "fra", "iad")); n != 0 {
		t.Fatalf("%d messages after 5:59", n)
	}
	d.exec(t, `UPDATE outbox SET created_at = now() - INTERVAL '6 hours 1 minute' WHERE user_id = $1`, d.user)
	// One new city never makes a message, two do.
	if n := d.store(t, d.slowRows(22, "sin")); n != 0 {
		t.Fatalf("%d messages for one city", n)
	}
	if n := d.store(t, d.slowRows(23, "iad", "fra")); n != 2 {
		t.Fatalf("%d messages after 6:01, want 2", n)
	}
	d.wantKeys(t, d.user, append(want, regKeys(d.mon, 23, ch1, ch2)...)...)

	// Another monitor of the same user has its own limit.
	var other string
	if err := d.owner.QueryRow(context.Background(), `INSERT INTO monitors (user_id, type, name, target)
		VALUES ($1, 'HTTP', 'other', 'https://example.com') RETURNING id`, d.user).Scan(&other); err != nil {
		t.Fatal(err)
	}
	d.policy(t, other, ch1, d.user, "REGRESSION")
	d.mon = other
	if n := d.store(t, d.slowRows(23, "fra", "iad")); n != 1 {
		t.Fatalf("%d messages for the other monitor, want 1", n)
	}
}

func TestShadowSendsNoRegressionNotice(t *testing.T) {
	d := newDet(t, DetectionShadow)
	d.policy(t, d.mon, d.channel(t, d.user, "DISCORD", true, false), d.user, "REGRESSION")
	d.rounds(t, 0, 5, 120)
	d.rounds(t, 5, 7, 1620)
	if n := len(d.s.latency[d.mon].waiting); n != 3 {
		t.Fatalf("%d candidates found, want 3: this test proves nothing", n)
	}
	d.wantKeys(t, d.user)
}

func TestOneCityNeverSends(t *testing.T) {
	d := newDet(t, DetectionOn)
	d.policy(t, d.mon, d.channel(t, d.user, "DISCORD", true, false), d.user, "REGRESSION")
	for i, ms := range append(slices.Repeat([]int32{120}, 5), slices.Repeat([]int32{1620}, 21)...) {
		e := probeVote(d.mon, "fra", detAt(i), ms)
		e.ExpectedRegions, e.Quorum = []string{"fra"}, 1
		d.process(t, e)
	}
	if n := d.regressions(t); n != 1 {
		t.Fatalf("%d regressions, want 1", n)
	}
	d.wantKeys(t, d.user)
}

// The deploy of the demo: after the last normal check, before the first slow one.
func TestRegressionNamesTheDeploy(t *testing.T) {
	d := newDet(t, DetectionOn)
	ch := d.channel(t, d.user, "DISCORD", true, false)
	d.policy(t, d.mon, ch, d.user, "REGRESSION")
	d.link(t, d.mon, "api")
	at := time.UnixMilli(detAt(4)).Add(20 * time.Second)
	dep := d.deploy(t, d.user, "api", "1.4.2", at)
	d.rounds(t, 0, 5, 120)
	d.rounds(t, 5, 7, 1620)
	if n := d.count(t, `SELECT count(*) FROM regressions WHERE monitor_id = $1 AND deploy_id = $2`, d.mon, dep); n != 3 {
		t.Fatalf("%d rows name the deploy, want 3", n)
	}
	rows := d.outbox(t, d.user)
	if len(rows) != 1 {
		t.Fatalf("outbox %+v", rows)
	}
	if s := rows[0].Payload["summary"].(string); !strings.Contains(s, " api 1.4.2 was deployed ") || !strings.HasSuffix(s, " before the first slow check and may be related.") {
		t.Fatalf("summary %q", s)
	}
	got, _ := rows[0].Payload["data"].(map[string]any)["deploy"].(map[string]any)
	if got["service"] != "api" || got["version"] != "1.4.2" || got["deployedAt"] != at.UTC().Format(isoMs) || len(got) != 3 {
		t.Fatalf("data.deploy %v", got)
	}
}

func TestSlowdownDeployWindow(t *testing.T) {
	d := newDet(t, DetectionOn)
	d.link(t, d.mon, "api")
	d.rounds(t, 0, 5, 120)
	d.rounds(t, 5, 1, 130) // still normal: the run of slow checks can begin like this
	d.rounds(t, 6, 6, 1620)
	rows := d.slowRows(4, "fra", "iad")
	for i := range rows {
		rows[i].DetectedMs = detAt(11)
	}
	changed, firstSlow := time.UnixMilli(detAt(4)), time.UnixMilli(detAt(6)+100) // probeVote starts 100 ms late
	lookup := func(rows []slowdown) (dep *Deploy, slow time.Time) {
		t.Helper()
		if err := dbtest.InTx(t, d.pool, func(tx pgx.Tx) (err error) {
			dep, slow, err = newDeployLookup(nil).findForSlowdown(context.Background(), tx, rows)
			return err
		}); err != nil {
			t.Fatal(err)
		}
		return dep, slow
	}
	for _, c := range []struct {
		name string
		at   time.Time
		in   bool
	}{
		{"15:00 before the changepoint", changed.Add(-15 * time.Minute), true},
		{"15:01 before the changepoint", changed.Add(-15*time.Minute - time.Second), false},
		{"after the changepoint", changed.Add(20 * time.Second), true},
		{"just before the first slow check", firstSlow.Add(-time.Second), true},
		{"after the first slow check", firstSlow.Add(time.Second), false},
	} {
		id := d.deploy(t, d.user, "api", "1", c.at)
		dep, slow := lookup(rows)
		if (dep != nil) != c.in || (dep != nil && dep.ID != id) || !slow.Equal(firstSlow) {
			t.Errorf("%s: %+v, first slow check %s", c.name, dep, slow)
		}
		d.exec(t, `DELETE FROM deploys WHERE id = $1`, id)
	}

	// Without a slow check in the table the window ends at the detection.
	for i := range rows {
		rows[i].AfterMs = 9_000
	}
	for after, in := range map[time.Duration]bool{0: true, time.Second: false} {
		id := d.deploy(t, d.user, "api", "1", time.UnixMilli(detAt(11)).Add(after))
		if dep, slow := lookup(rows); (dep != nil) != in || !slow.IsZero() {
			t.Errorf("%s after the detection: %+v, %s", after, dep, slow)
		}
		d.exec(t, `DELETE FROM deploys WHERE id = $1`, id)
	}
}

func TestRegressionIsStoredWhenDeployLookupFails(t *testing.T) {
	d := newDet(t, DetectionOn)
	ch := d.channel(t, d.user, "DISCORD", true, false)
	d.policy(t, d.mon, ch, d.user, "REGRESSION")
	d.link(t, d.mon, "api")
	d.deploy(t, d.user, "api", "1.4.2", time.UnixMilli(detAt(4)))
	var buf lockedBuffer
	rows := d.slowRows(4, "fra", "iad")
	// One transaction that is rolled back, so no other test sees the missing grant.
	err := dbtest.InTx(t, d.owner, func(tx pgx.Tx) error {
		ctx := context.Background()
		for _, sql := range []string{`REVOKE SELECT ON deploys FROM ka_evaluator`, `SET LOCAL ROLE ka_evaluator`} {
			if _, err := tx.Exec(ctx, sql); err != nil {
				return err
			}
		}
		if err := nameDeploys(ctx, tx, rows, newDeployLookup(slog.New(slog.NewJSONHandler(&buf, nil)))); err != nil {
			return err
		}
		inserted, err := insertRegressions(ctx, tx, rows)
		if err != nil {
			return err
		}
		queued, err := queueRegressionNotices(ctx, tx, inserted, nil, testNow())
		if err != nil {
			return err
		}
		if len(inserted) != 2 || inserted[0].Deploy != nil || inserted[0].UserID != d.user || queued != 1 {
			t.Errorf("inserted %+v, %d messages; want 2 without a deploy and 1", inserted, queued)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if logged := buf.lines(t, "deploy lookup failed, slowdown is stored without it"); len(logged) != 1 || logged[0]["reason"] != "SQLSTATE 42501" {
		t.Fatalf("log %v", logged)
	}
}
