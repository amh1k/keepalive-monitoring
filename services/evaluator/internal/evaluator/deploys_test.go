package evaluator

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/amh1k/keepalive-monitoring/pkg/dbtest"
)

func TestDeploySentence(t *testing.T) {
	first := time.Date(2026, 12, 22, 10, 0, 0, 0, time.UTC)
	for d, want := range map[time.Duration]string{
		-15 * time.Minute: "api 1.4.2 was deployed 15 minutes before the first failure and may be related.",
		-3 * time.Minute:  "api 1.4.2 was deployed 3 minutes before the first failure and may be related.",
		-time.Minute:      "api 1.4.2 was deployed 1 minute before the first failure and may be related.",
		0:                 "api 1.4.2 was deployed around the same time as the first failure and may be related.",
		40 * time.Second:  "api 1.4.2 was deployed around the same time as the first failure and may be related.",
		5 * time.Minute:   "api 1.4.2 was deployed around the same time as the first failure and may be related.",
		50 * time.Minute:  "api 1.4.2 was deployed 50 minutes after the first failure and may be related.",
	} {
		if got := DeploySentence(Deploy{Service: "api", Version: "1.4.2", At: first.Add(d)}, first); got != want {
			t.Errorf("%s:\n got %q\nwant %q", d, got, want)
		}
	}
	if got := DeploySentence(Deploy{Service: "api", At: first}, first); !strings.HasPrefix(got, "api was deployed ") {
		t.Errorf("no version: %q", got)
	}
}

func TestOneLine(t *testing.T) {
	for in, want := range map[string]string{
		"1.4.2":                    "1.4.2",
		"1.4\r\n\r\nBcc: a@b.test": "1.4 Bcc: a@b.test",
		"\x1b[31mred\x07\x7f":      "[31mred",
		"a\u202eb\u200bc\u2028d":   "abc d",
		"\n\t":                     "",
		"bad\xff":                  "bad",
		"v1 <b>*x*</b>":            "v1 <b>*x*</b>", // the senders escape
	} {
		if got := oneLine(in); got != want {
			t.Errorf("%q: %q, want %q", in, got, want)
		}
	}
}

func TestWithDeployKeepsTheDiagnosis(t *testing.T) {
	first := time.Date(2026, 12, 22, 10, 0, 0, 0, time.UTC)
	d := Deploy{Service: "api", Version: strings.Repeat("é", 128), At: first.Add(-3 * time.Minute)}
	bare := d
	bare.Version = ""
	short, sentence := len(DeploySentence(bare, first)), len(DeploySentence(d, first))
	for name, c := range map[string]struct {
		diagnosis int
		check     func(rest string) bool
	}{
		"fits":              {maxSummary - sentence - 1, func(r string) bool { return r == " "+DeploySentence(d, first) }},
		"version shortened": {maxSummary - sentence, func(r string) bool { return strings.Contains(r, "éé… was deployed 3 minutes") }},
		"version left out":  {maxSummary - short - 1, func(r string) bool { return r == " "+DeploySentence(bare, first) }},
		"no room":           {maxSummary - short, func(r string) bool { return r == "" }},
	} {
		diagnosis := strings.Repeat("d", c.diagnosis)
		got := withDeploy(diagnosis, d, first)
		rest, whole := strings.CutPrefix(got, diagnosis)
		if !whole || len(got) > maxSummary || strings.ToValidUTF8(got, "") != got || !c.check(rest) {
			t.Errorf("%s: %d bytes, diagnosis whole %v, then %q", name, len(got), whole, rest)
		}
	}
}

// fakeTx answers a deployLookup without a database.
type fakeTx struct {
	pgx.Tx
	sql     []string
	find    func() error
	execErr map[string]error // by the first word
}

type fakeRow func(dest ...any) error

func (r fakeRow) Scan(dest ...any) error { return r(dest...) }

func (f *fakeTx) Exec(_ context.Context, sql string, _ ...any) (pgconn.CommandTag, error) {
	f.sql = append(f.sql, sql)
	return pgconn.CommandTag{}, f.execErr[strings.Fields(sql)[0]]
}

func (f *fakeTx) QueryRow(_ context.Context, sql string, _ ...any) pgx.Row {
	if strings.Contains(sql, "SELECT now()") {
		return fakeRow(func(dest ...any) error { *dest[0].(*time.Time) = time.Now(); return nil })
	}
	f.sql = append(f.sql, "find")
	return fakeRow(func(...any) error { return f.find() })
}

const (
	openFind = "SAVEPOINT find_deploy; SET LOCAL statement_timeout = 250"
	endFind  = "ROLLBACK TO SAVEPOINT find_deploy; RELEASE SAVEPOINT find_deploy"
)

func TestDeployLookupAlwaysEndsItsSavepoint(t *testing.T) {
	for name, find := range map[string]func() error{
		"found":        func() error { return nil },
		"none":         func() error { return pgx.ErrNoRows },
		"query failed": func() error { return &pgconn.PgError{Code: "42501", Message: "secret"} },
		"bad row":      func() error { return errors.New("can't scan secret") },
	} {
		var buf lockedBuffer
		tx := &fakeTx{find: find}
		d, _, err := newDeployLookup(slog.New(slog.NewJSONHandler(&buf, nil))).find(context.Background(), tx, "m", time.Now())
		if err != nil || (d != nil) != (name == "found") {
			t.Errorf("%s: %v, %v", name, d, err)
		}
		if !slices.Equal(tx.sql, []string{openFind, "find", endFind}) {
			t.Errorf("%s: statements %q", name, tx.sql)
		}
		if strings.Contains(string(buf.b), "secret") {
			t.Errorf("%s: log has the error's text: %s", name, buf.b)
		}
	}
	// A transaction that can't go back is unusable: the batch must fail, and be tried again.
	broken := errors.New("conn closed")
	for _, word := range []string{"SAVEPOINT", "ROLLBACK"} {
		tx := &fakeTx{find: func() error { return nil }, execErr: map[string]error{word: broken}}
		if _, _, err := newDeployLookup(slog.New(slog.DiscardHandler)).find(context.Background(), tx, "m", time.Now()); !errors.Is(err, broken) {
			t.Errorf("%s failed: %v", word, err)
		}
	}
}

func TestSlowDeployLookupsStopAtTheBudget(t *testing.T) {
	var buf lockedBuffer
	l := newDeployLookup(slog.New(slog.NewJSONHandler(&buf, nil)))
	l.left = 30 * time.Millisecond
	tx := &fakeTx{find: func() error { time.Sleep(20 * time.Millisecond); return &pgconn.PgError{Code: "57014"} }}
	for range 10 {
		if _, _, err := l.find(context.Background(), tx, "m", time.Now()); err != nil {
			t.Fatal(err)
		}
	}
	n := 0
	for _, s := range tx.sql {
		if s == "find" {
			n++
		}
	}
	if n < 1 || n > 2 {
		t.Fatalf("%d lookups, want at most 2", n)
	}
	if got := len(buf.lines(t, "deploy lookups are slow, skipped for the rest of the batch")); got != 1 {
		t.Fatalf("logged %d times that lookups are skipped", got)
	}
}

// --- database tests ---

func (e *testEnv) link(t *testing.T, mon string, services ...string) {
	t.Helper()
	for _, s := range services {
		e.exec(t, `INSERT INTO monitor_deploy_links (monitor_id, service) VALUES ($1, $2)`, mon, s)
	}
}

func (e *testEnv) deploy(t *testing.T, user, service, version string, at time.Time) string {
	t.Helper()
	var id string
	if err := e.owner.QueryRow(context.Background(), `INSERT INTO deploys (user_id, service, version, deployed_at)
		VALUES ($1, $2, $3, $4) RETURNING id`, user, service, version, at).Scan(&id); err != nil {
		t.Fatal(err)
	}
	return id
}

// found is findDeploy as the evaluator's role.
func (e *testEnv) found(t *testing.T, mon string, first, opened time.Time) *Deploy {
	t.Helper()
	var d *Deploy
	if err := dbtest.InTx(t, e.pool, func(tx pgx.Tx) (err error) {
		d, err = findDeploy(context.Background(), tx, mon, first, opened)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	return d
}

func TestFindDeployWindow(t *testing.T) {
	e := newEnv(t)
	mon, user := e.newMonitor(t, 1)
	e.link(t, mon, "api")
	first := time.UnixMilli(sched(3))
	opened := first.Add(2 * time.Minute)
	for _, c := range []struct {
		name string
		at   time.Time
		in   bool
	}{
		{"15:00 before", first.Add(-15 * time.Minute), true},
		{"15:01 before", first.Add(-15*time.Minute - time.Second), false},
		{"after the first failure", first.Add(time.Minute), true},
		{"when it opens", opened, true},
		{"after it opened", opened.Add(time.Second), false},
	} {
		id := e.deploy(t, user, "api", "1.4.2", c.at)
		d := e.found(t, mon, first, opened)
		if (d != nil) != c.in {
			t.Errorf("%s: found %v, want %v", c.name, d, c.in)
		}
		if d != nil && (d.ID != id || d.Service != "api" || d.Version != "1.4.2" || !d.At.Equal(c.at)) {
			t.Errorf("%s: %+v", c.name, d)
		}
		e.exec(t, `DELETE FROM deploys WHERE id = $1`, id)
	}
}

func TestFindDeployNewest(t *testing.T) {
	e := newEnv(t)
	mon, user := e.newMonitor(t, 1)
	e.link(t, mon, "api", "worker")
	first := time.UnixMilli(sched(3))
	e.deploy(t, user, "api", "1", first.Add(-10*time.Minute))
	want := e.deploy(t, user, "worker", "2\n\x1b", first.Add(-2*time.Minute))
	e.deploy(t, user, "api", "3", first.Add(-5*time.Minute))
	e.deploy(t, user, "web", "4", first.Add(-time.Minute)) // not linked
	if d := e.found(t, mon, first, first.Add(time.Minute)); d == nil || d.ID != want || d.Version != "2" {
		t.Fatalf("%+v, want %s", d, want)
	}
}

func TestDeployOfAnotherUser(t *testing.T) {
	e := newEnv(t)
	mon, _ := e.newMonitor(t, 1)
	theirMon, them := e.newMonitor(t, 1)
	e.link(t, mon, "api")
	e.link(t, theirMon, "api")
	first := time.UnixMilli(sched(3))
	e.deploy(t, them, "api", "theirs", first.Add(-time.Minute))
	if d := e.found(t, mon, first, first.Add(time.Minute)); d != nil {
		t.Fatalf("found another user's deploy: %+v", d)
	}
	if d := e.found(t, theirMon, first, first.Add(time.Minute)); d == nil {
		t.Fatal("fixture: the owner's own monitor should find it")
	}
}

// deployEvents counts the DEPLOY_DETECTED events of the monitor's incidents.
func (e *testEnv) deployEvents(t *testing.T, mon string) int {
	t.Helper()
	return e.count(t, `SELECT count(*) FROM incident_events ev JOIN incidents i ON i.id = ev.incident_id
		WHERE i.monitor_id = $1 AND ev.kind = 'DEPLOY_DETECTED'`, mon)
}

func TestIncidentNamesTheDeploy(t *testing.T) {
	e := newEnv(t)
	q, user := e.seq(t, 1, 1)
	ch := e.channel(t, user, "DISCORD", true, false)
	e.policy(t, q.mon, ch, user, "DOWN", "RECOVERED")
	e.link(t, q.mon, "api")
	dep := e.deploy(t, user, "api", "1.4.2", time.UnixMilli(sched(1)).Add(-3*time.Minute))

	b := q.batch(t, 1, Down)
	for range 2 { // the second is a replay
		if _, err := q.store.Commit(context.Background(), b); err != nil {
			t.Fatal(err)
		}
	}
	all := []string{"fra", "iad", "sin"}
	want := Diagnose("HTTP_5XX", all, all) + " api 1.4.2 was deployed 3 minutes before the first failure and may be related."
	inc := e.incidentID(t, q.mon)
	if n := e.count(t, `SELECT count(*) FROM incidents WHERE monitor_id = $1 AND suspected_deploy_id = $2 AND summary = $3`, q.mon, dep, want); n != 1 {
		t.Fatalf("%d incidents that name the deploy, want 1", n)
	}
	if n := e.count(t, `SELECT count(*) FROM incident_events WHERE incident_id = $1 AND kind = 'DEPLOY_DETECTED'
		AND actor_user_id IS NULL AND NOT is_public AND data->>'deploy_id' = $2 AND data->>'service' = 'api' AND data->>'version' = '1.4.2'
		AND (data->>'deployed_at')::timestamptz = $3`, inc, dep, time.UnixMilli(sched(1)).Add(-3*time.Minute)); n != 1 || e.deployEvents(t, q.mon) != 1 {
		t.Fatalf("%d matching DEPLOY_DETECTED events of %d, want 1 of 1", n, e.deployEvents(t, q.mon))
	}
	rows := e.outbox(t, user)
	if len(rows) != 1 || rows[0].Payload["summary"] != want {
		t.Fatalf("outbox %+v", rows)
	}
	checkPayloadShape(t, rows[0].Payload, "alert_payload_down.json")

	// The recovery says what recovered, not what may have caused it.
	q.round(t, 2, Up)
	for _, r := range e.outbox(t, user) {
		if s, _ := r.Payload["summary"].(string); r.Event == "RECOVERED" && strings.Contains(s, "deployed") {
			t.Fatalf("RECOVERED repeats the deploy: %q", s)
		}
	}

	e.exec(t, `DELETE FROM deploys WHERE id = $1`, dep)
	if n := e.count(t, `SELECT count(*) FROM incidents WHERE id = $1 AND suspected_deploy_id IS NULL AND summary = $2`, inc, want); n != 1 {
		t.Fatal("deleting the deploy should clear only the link")
	}
}

// A leader that doesn't know of the open incident tries to open it again.
func TestOpenIncidentGetsNoLaterDeploy(t *testing.T) {
	e := newEnv(t)
	q, user := e.seq(t, 1, 1)
	e.subscribe(t, q.mon, user)
	e.link(t, q.mon, "api")
	q.round(t, 1, Down)
	before := len(e.outbox(t, user))
	e.deploy(t, user, "api", "1.4.2", time.UnixMilli(sched(2)).Add(-time.Second))
	q.state = MonitorState{Verdict: Unknown}
	b := q.batch(t, 2, Down)
	if b.Applied[0].Effect.Open == nil {
		t.Fatal("fixture: the round should try to open an incident")
	}
	if c, err := q.store.Commit(context.Background(), b); err != nil || c.Alerts != 0 {
		t.Fatalf("%d alerts, %v", c.Alerts, err)
	}
	if n := e.count(t, `SELECT count(*) FROM incidents WHERE monitor_id = $1 AND suspected_deploy_id IS NULL
		AND summary NOT LIKE '%deployed%'`, q.mon); n != 1 || e.deployEvents(t, q.mon) != 0 || len(e.outbox(t, user)) != before {
		t.Fatal("the open incident changed")
	}
}

func TestCronJobIncidentNamesTheDeploy(t *testing.T) {
	e := newEnv(t)
	mon, user := e.newCron(t, sched(0))
	e.link(t, mon, "jobs")
	deadline := time.UnixMilli(sched(1))
	dep := e.deploy(t, user, "jobs", "7", deadline.Add(-3*time.Minute))
	cfg := MonitorConfig{UserID: user, FailureThreshold: 1, RecoveryThreshold: 1, Name: "Nightly backup"}
	if _, err := (&Store{Pool: e.pool}).Commit(context.Background(), batchFor(t, cfg, hbMiss(mon, sched(1)))); err != nil {
		t.Fatal(err)
	}
	want := DiagnoseHeartbeat("HEARTBEAT_MISSED", deadline) + " jobs 7 was deployed 3 minutes before the first failure and may be related."
	if n := e.count(t, `SELECT count(*) FROM incidents WHERE monitor_id = $1 AND suspected_deploy_id = $2 AND summary = $3`, mon, dep, want); n != 1 {
		t.Fatalf("%d incidents that name the deploy, want 1", n)
	}
}

func TestIncidentOpensWhenDeployLookupFails(t *testing.T) {
	e := newEnv(t)
	q, user := e.seq(t, 1, 1)
	e.subscribe(t, q.mon, user)
	e.link(t, q.mon, "api")
	e.deploy(t, user, "api", "1.4.2", time.UnixMilli(sched(1)).Add(-3*time.Minute))
	b := q.batch(t, 1, Down)
	closed := map[RoundKey]bool{b.Applied[0].Round.Key: true}
	var buf lockedBuffer

	// Everything in one transaction that is rolled back, so no other test sees the missing grant.
	err := dbtest.InTx(t, e.owner, func(tx pgx.Tx) error {
		ctx := context.Background()
		exec := func(sql string) {
			t.Helper()
			if _, err := tx.Exec(ctx, sql); err != nil {
				t.Fatalf("%s: %v", sql, err)
			}
		}
		timeout := func() (s string) {
			t.Helper()
			if err := tx.QueryRow(ctx, `SHOW statement_timeout`).Scan(&s); err != nil {
				t.Fatal(err)
			}
			return s
		}
		exec(`REVOKE SELECT ON deploys FROM ka_evaluator`)
		exec(`SET LOCAL ROLE ka_evaluator`)
		before := timeout()
		alerts, err := writeIncidents(ctx, tx, b.Applied, closed, newDeployLookup(slog.New(slog.NewJSONHandler(&buf, nil))))
		if err != nil {
			return err
		}
		if alerts != 2 || timeout() != before {
			t.Errorf("%d alerts, want 2; statement_timeout %s, was %s", alerts, timeout(), before)
		}
		exec(`RESET ROLE`)
		all := []string{"fra", "iad", "sin"}
		var incidents, opened, queued, detected, outbox int
		if err := tx.QueryRow(ctx, `
			SELECT (SELECT count(*) FROM incidents WHERE monitor_id = $1::text::uuid AND suspected_deploy_id IS NULL AND summary = $2),
			       count(*) FILTER (WHERE ev.kind = 'OPENED'), count(*) FILTER (WHERE ev.kind = 'ALERT_QUEUED'),
			       count(*) FILTER (WHERE ev.kind = 'DEPLOY_DETECTED'),
			       (SELECT count(*) FROM outbox WHERE user_id = $3::text::uuid AND payload->>'summary' = $2)
			FROM incident_events ev JOIN incidents i ON i.id = ev.incident_id WHERE i.monitor_id = $1::text::uuid`,
			q.mon, Diagnose("HTTP_5XX", all, all), user).Scan(&incidents, &opened, &queued, &detected, &outbox); err != nil {
			return err
		}
		if got := [5]int{incidents, opened, queued, detected, outbox}; got != [5]int{1, 1, 2, 0, 2} {
			t.Errorf("incidents, OPENED, ALERT_QUEUED, DEPLOY_DETECTED, outbox: %v", got)
		}
		// Last, because it fails when the savepoint is gone, as it should be.
		if _, err := tx.Exec(ctx, `ROLLBACK TO SAVEPOINT find_deploy`); dbtest.PgCode(err) != "3B001" {
			t.Errorf("the savepoint is still there: %v", err)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	logged := buf.lines(t, "deploy lookup failed, incident opens without it")
	if len(logged) != 1 || logged[0]["reason"] != "SQLSTATE 42501" || logged[0]["monitor_id"] != q.mon {
		t.Fatalf("log %v", logged)
	}
}

func TestSlowDeployLookupDoesNotHoldTheBatch(t *testing.T) {
	e := newEnv(t)
	q, user := e.seq(t, 1, 1)
	e.subscribe(t, q.mon, user)
	q.store.Log = slog.New(slog.NewTextHandler(io.Discard, nil))
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	b := q.batch(t, 1, Down)
	// The links and not deploys: the incident's foreign key check locks deploys too.
	if err := dbtest.InTx(t, e.owner, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `LOCK TABLE monitor_deploy_links IN ACCESS EXCLUSIVE MODE`); err != nil {
			return err
		}
		c, err := q.store.Commit(ctx, b)
		if err == nil && c.Alerts != 2 {
			t.Errorf("%d alerts, want 2", c.Alerts)
		}
		return err
	}); err != nil {
		t.Fatal(err)
	}
	if n := e.count(t, `SELECT count(*) FROM incidents WHERE monitor_id = $1 AND status = 'OPEN' AND suspected_deploy_id IS NULL`, q.mon); n != 1 {
		t.Fatalf("%d open incidents, want 1", n)
	}
}
