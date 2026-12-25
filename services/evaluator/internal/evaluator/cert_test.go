package evaluator

import (
	"context"
	"fmt"
	"io"
	"log/slog"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/redis/go-redis/v9"

	"github.com/amh1k/keepalive-monitoring/pkg/checks"
	"github.com/amh1k/keepalive-monitoring/pkg/kapb"
	"github.com/amh1k/keepalive-monitoring/pkg/pipeline"
)

func TestCertStep(t *testing.T) {
	now := time.Date(2026, 12, 22, 10, 0, 0, 0, time.UTC)
	const h = time.Hour
	cases := []struct {
		name           string
		lifetime, left time.Duration // lifetime 0: start unknown
		warnDays, want int           // want 0: no warning
	}{
		{"90-day, 15 days left", 90 * day, 15 * day, 14, 0},
		{"90-day, just over 14 days", 90 * day, 14*day + time.Second, 14, 0},
		{"90-day, 14 days", 90 * day, 14 * day, 14, 14},
		{"90-day, 4 days", 90 * day, 4 * day, 14, 14},
		{"90-day, 3 days", 90 * day, 3 * day, 14, 3},
		{"90-day, 20 hours", 90 * day, 20 * h, 14, 1},
		{"90-day, expired", 90 * day, -h, 14, 0},
		{"90-day, expiring now", 90 * day, 0, 14, 0},
		{"90-day, asked for 60 days", 90 * day, 30 * day, 60, 30},
		{"6-day, 3 days", 6 * day, 3 * day, 14, 0},
		{"6-day, 2 days", 6 * day, 2 * day, 14, 2},
		{"6-day, 20 hours", 6 * day, 20 * h, 14, 1},
		{"1-day, 23 hours", day, 23 * h, 14, 1},
		{"unknown start, 14 days", 0, 14 * day, 14, 14},
		{"unknown start, 3 days", 0, 3 * day, 14, 3},
		{"unknown start, 1 day", 0, day, 14, 1},
		{"warn 2 days, 3 days left", 90 * day, 3 * day, 2, 0},
		{"warn 2 days, 2 days left", 90 * day, 2 * day, 2, 2},
		{"warn 1 day, 2 days left", 90 * day, 2 * day, 1, 0},
	}
	for _, c := range cases {
		cert := Cert{NotAfter: now.Add(c.left)}
		if c.lifetime > 0 {
			cert.NotBefore = cert.NotAfter.Add(-c.lifetime)
		}
		if got, ok := CertStep(now, cert, c.warnDays); got != c.want || ok != (c.want > 0) {
			t.Errorf("%s: %d, %v; want %d", c.name, got, ok, c.want)
		}
	}
}

func TestEarliestCertAcrossCities(t *testing.T) {
	at := time.Date(2027, 1, 5, 10, 12, 0, 0, time.UTC)
	cert := func(days int, issuer string) *Cert {
		return &Cert{NotAfter: at.Add(time.Duration(days) * day), Issuer: issuer}
	}
	r := &Round{ExpectedRegions: regions3, Settled: map[string]Vote{
		"fra": {Eligible: true, Cert: cert(90, "new")},
		"iad": {Eligible: true, Cert: cert(5, "old")},
		"sin": {Eligible: true, Cert: cert(60, "other")},
	}}
	if c, ok := EarliestCert(r); !ok || c != *cert(5, "old") {
		t.Fatalf("%+v %v", c, ok)
	}
	r.Settled["iad"] = Vote{Eligible: false, Cert: cert(5, "old")} // late, or from an unhealthy probe
	r.Settled["sin"] = Vote{Eligible: true}
	if c, ok := EarliestCert(r); !ok || c != *cert(90, "new") {
		t.Fatalf("%+v %v", c, ok)
	}
	delete(r.Settled, "fra")
	if c, ok := EarliestCert(r); ok {
		t.Fatalf("no certificate expected, got %+v", c)
	}
}

func TestCertOfResult(t *testing.T) {
	r := &kapb.CheckResult{TlsNotAfterMs: ptr(int64(2_000_000)), TlsNotBeforeMs: ptr(int64(1_000_000)), TlsIssuer: "R\x0011"}
	if c := certOf(r); c == nil || c.NotAfter.UnixMilli() != 2_000_000 || c.NotBefore.UnixMilli() != 1_000_000 || c.Issuer != "R11" {
		t.Fatalf("%+v", c)
	}
	r.TlsNotBeforeMs = nil
	if c := certOf(r); c == nil || !c.NotBefore.IsZero() {
		t.Fatalf("unknown start: %+v", c)
	}
	for class, want := range map[string]bool{checks.HTTP5xx: true, checks.TLSExpired: true, checks.TLSUntrusted: false, checks.TLSHostname: false} {
		r.ErrorClass = class
		if got := certOf(r) != nil; got != want {
			t.Errorf("%s: certificate %v, want %v", class, got, want)
		}
	}
	if certOf(&kapb.CheckResult{}) != nil {
		t.Error("certificate without a date")
	}
}

func TestLatestCertsSkipsOlderRounds(t *testing.T) {
	old, renewed := &Cert{NotAfter: time.Unix(1000, 0)}, &Cert{NotAfter: time.Unix(9000, 0)}
	round := func(mon string, sched, last int64, c *Cert) Applied {
		return Applied{Known: true, State: MonitorState{LastRoundAt: time.UnixMilli(last)}, Round: &Round{Key: RoundKey{mon, sched},
			ExpectedRegions: []string{"fra"}, Settled: map[string]Vote{"fra": {Eligible: true, Cert: c}}}}
	}
	applied := []Applied{
		round("a", 1, 1, old), round("a", 2, 2, renewed), round("a", 3, 3, nil),
		round("b", 1, 5, old), // older than the state: Apply ignored it
		round("c", 1, 1, old), // not closed by this commit
	}
	closed := map[RoundKey]bool{{"a", 1}: true, {"a", 2}: true, {"a", 3}: true, {"b", 1}: true}
	got := latestCerts(applied, closed)
	if len(got) != 1 || got[0].Round.Key != (RoundKey{"a", 2}) || got[0].Cert != *renewed {
		t.Fatalf("%+v", got)
	}
}

func TestCertNoticeShowsTheTimeReallyLeft(t *testing.T) {
	now := time.Date(2026, 12, 22, 10, 0, 0, 0, time.UTC)
	for _, c := range []struct {
		left time.Duration
		step int
		want string
	}{
		{14*day - time.Minute, 14, "in 14 days, on 5 January 2027 at 09:59 UTC."},
		{9 * day, 14, "in 9 days, on 31 December 2026 at 10:00 UTC."},
		{2 * day, 3, "in 2 days, on 24 December 2026 at 10:00 UTC."},
		{day, 1, "in 1 day, on 23 December 2026 at 10:00 UTC."},
		{20 * time.Hour, 1, "in 1 day, on 23 December 2026 at 06:00 UTC."},
		{2 * time.Hour, 1, "in less than 12 hours, on 22 December 2026 at 12:00 UTC."},
	} {
		n := certNotice("m", MonitorConfig{Name: "Mail", Target: "mail.example.com:993"}, Cert{NotAfter: now.Add(c.left)}, c.step, now)
		if want := "The certificate for mail.example.com expires " + c.want; n.Summary != want {
			t.Errorf("got  %s\nwant %s", n.Summary, want)
		}
		if len(n.Facts) != 1 || n.Data["issuer"] != nil {
			t.Errorf("unknown issuer: %+v %v", n.Facts, n.Data)
		}
	}
}

func TestWarnedCertsForget(t *testing.T) {
	w := warnedCerts{}
	now := time.Unix(1_000_000, 0)
	a := certWarning{"a", "cert:a:1:14"}
	w.add([]certWarning{a, {"b", "cert:b:1:14"}}, now)
	if !w.has(a, now.Add(59*time.Minute)) || w.has(a, now.Add(time.Hour)) || w.has(certWarning{"a", "cert:a:1:3"}, now) {
		t.Fatal("only the same key within the hour counts")
	}
	w.add([]certWarning{{"c", "cert:c:1:14"}}, now.Add(time.Hour))
	if len(w) != 1 {
		t.Fatalf("old entries kept: %v", w)
	}
}

// --- database tests ---

// certLeader is a Service driven batch by batch, with its own clock.
type certLeader struct {
	*Service
	now time.Time
}

func (e *testEnv) certLeader(t *testing.T, now time.Time) *certLeader {
	t.Helper()
	l := &certLeader{now: now}
	l.Service = NewService(Config{Now: func() time.Time { return l.now }}, &Store{Pool: e.pool}, ackStream{}, e.rdb,
		slog.New(slog.NewTextHandler(io.Discard, nil)))
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	if !l.rebuild(ctx, 0) {
		t.Fatal("rebuild failed")
	}
	return l
}

func messages(t *testing.T, entries ...*kapb.ResultEntry) []redis.XMessage {
	t.Helper()
	var out []redis.XMessage
	for i, en := range entries {
		fields, err := pipeline.Encode(en, pipeline.NewTraceparent())
		if err != nil {
			t.Fatal(err)
		}
		out = append(out, redis.XMessage{ID: fmt.Sprintf("1-%d", i), Values: fields})
	}
	return out
}

// feed processes the entries as one batch; it returns after the commit.
func (l *certLeader) feed(t *testing.T, entries ...*kapb.ResultEntry) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	l.process(ctx, messages(t, entries...))
	if ctx.Err() != nil {
		t.Fatal("the batch wasn't committed in time")
	}
}

// withCert gives every entry a certificate with a lifetime of 90 days.
func withCert(entries []*kapb.ResultEntry, notAfter time.Time, issuer string) []*kapb.ResultEntry {
	for _, en := range entries {
		en.Result.TlsNotAfterMs = ptr(notAfter.UnixMilli())
		en.Result.TlsNotBeforeMs = ptr(notAfter.Add(-90 * day).UnixMilli())
		en.Result.TlsIssuer = issuer
	}
	return entries
}

func (e *testEnv) storedCert(t *testing.T, mon string) (notAfter *time.Time, issuer *string, verdict string) {
	t.Helper()
	if err := e.owner.QueryRow(context.Background(), `SELECT tls_not_after, tls_issuer, verdict::text FROM monitor_state WHERE monitor_id = $1`,
		mon).Scan(&notAfter, &issuer, &verdict); err != nil {
		t.Fatal(err)
	}
	return notAfter, issuer, verdict
}

func (e *testEnv) wantCert(t *testing.T, mon string, notAfter time.Time, issuer string) {
	t.Helper()
	na, is, _ := e.storedCert(t, mon)
	got := ""
	if is != nil {
		got = *is
	}
	if na == nil || !na.Equal(notAfter) || got != issuer {
		t.Fatalf("stored certificate %v from %q, want %v from %q", na, got, notAfter, issuer)
	}
}

func certKeys(mon string, notAfter time.Time, step int, channels ...string) []string {
	var out []string
	for _, c := range channels {
		out = append(out, fmt.Sprintf("cert:%s:%d:%d:%s", mon, notAfter.Unix(), step, c))
	}
	return out
}

func (e *testEnv) wantKeys(t *testing.T, user string, want ...string) {
	t.Helper()
	var got []string
	for _, r := range e.outbox(t, user) {
		got = append(got, r.Key)
	}
	slices.Sort(got)
	want = slices.Sorted(slices.Values(want))
	if !slices.Equal(got, want) {
		t.Fatalf("outbox keys\n got %s\nwant %s", strings.Join(got, "\n     "), strings.Join(want, "\n     "))
	}
}

func testNow() time.Time { return time.Now().UTC().Truncate(time.Second) }

func TestCertWarningOnce(t *testing.T) {
	e := newEnv(t)
	mon, user := e.newMonitor(t, 2)
	ch1, ch2 := e.channel(t, user, "DISCORD", true, false), e.channel(t, user, "EMAIL", true, true)
	e.policy(t, mon, ch1, user, "DOWN", "CERT_EXPIRY")
	e.policy(t, mon, ch2, user, "CERT_EXPIRY")
	start := testNow()
	notAfter := start.Add(14*day - time.Hour)
	round := func(n int) []*kapb.ResultEntry { return withCert(roundEntries(mon, sched(n), true), notAfter, "R11") }

	l := e.certLeader(t, start)
	for n := 1; n <= 50; n++ {
		l.feed(t, round(n)...)
	}
	want := certKeys(mon, notAfter, 14, ch1, ch2)
	e.wantKeys(t, user, want...)
	for _, r := range e.outbox(t, user) {
		checkPayloadShape(t, r.Payload, "notice_payload_cert.json")
		if r.Event != "CERT_EXPIRY" || r.Status != "PENDING" || r.Traceparent == nil || !pipeline.ValidTraceparent(*r.Traceparent) ||
			!strings.HasPrefix(r.Payload["summary"].(string), "The certificate for example.com expires in 14 days, on ") {
			t.Fatalf("row %+v", r)
		}
	}
	if n := e.count(t, `SELECT count(*) FROM outbox WHERE user_id = $1 AND incident_id IS NOT NULL`, user); n != 0 {
		t.Fatalf("%d notices belong to an incident", n)
	}
	e.wantCert(t, mon, notAfter, "R11")
	if _, _, v := e.storedCert(t, mon); v != "UP" {
		t.Fatalf("verdict %s, want UP", v)
	}

	l.now = start.Add(2 * time.Hour) // the in-memory entry is over: only the key stops a repeat
	l.feed(t, round(51)...)
	e.wantKeys(t, user, want...)

	l = e.certLeader(t, start) // restart
	l.feed(t, round(51)...)    // replay
	l.feed(t, round(52)...)
	e.wantKeys(t, user, want...)

	l.now = notAfter.Add(-3 * day)
	l.feed(t, round(53)...)
	l.now = notAfter.Add(-20 * time.Hour)
	l.feed(t, round(54)...)
	l.now = notAfter.Add(time.Hour)
	l.feed(t, round(55)...)
	want = append(want, certKeys(mon, notAfter, 3, ch1, ch2)...)
	e.wantKeys(t, user, append(want, certKeys(mon, notAfter, 1, ch1, ch2)...)...)
}

func TestCertWarningRespectsPolicy(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	mon, user := e.newMonitor(t, 2)
	good := e.channel(t, user, "SLACK", true, false)
	e.policy(t, mon, good, user, "CERT_EXPIRY")
	e.policy(t, mon, e.channel(t, user, "DISCORD", true, false), user, "DOWN", "RECOVERED")
	e.policy(t, mon, e.channel(t, user, "WEBHOOK", false, false), user, "CERT_EXPIRY")
	email := e.channel(t, user, "EMAIL", true, false)
	e.policy(t, mon, email, user, "CERT_EXPIRY")
	now := testNow()
	notAfter := now.Add(10 * day)

	l := e.certLeader(t, now)
	l.feed(t, withCert(roundEntries(mon, sched(1), true), notAfter, "R11")...)
	e.wantKeys(t, user, certKeys(mon, notAfter, 14, good)...)

	// An address confirmed later still gets the warning, within the hour.
	if _, err := e.owner.Exec(ctx, `UPDATE notification_channels SET verified_at = now() WHERE id = $1`, email); err != nil {
		t.Fatal(err)
	}
	l.now = now.Add(certRetry)
	l.feed(t, withCert(roundEntries(mon, sched(2), true), notAfter, "R11")...)
	e.wantKeys(t, user, certKeys(mon, notAfter, 14, good, email)...)

	for name, set := range map[string]string{"demo": "is_demo = true", "paused": "paused_at = now()", "deleted": "deleted_at = now()"} {
		t.Run(name, func(t *testing.T) {
			mon, user := e.newMonitor(t, 2)
			e.policy(t, mon, e.channel(t, user, "SLACK", true, false), user, "CERT_EXPIRY")
			l := e.certLeader(t, now) // knows the monitor as it was: a round in flight
			if _, err := e.owner.Exec(ctx, `UPDATE monitors SET `+set+` WHERE id = $1`, mon); err != nil {
				t.Fatal(err)
			}
			if name == "demo" {
				l = e.certLeader(t, now)
			}
			l.feed(t, withCert(roundEntries(mon, sched(1), true), notAfter, "R11")...)
			e.wantKeys(t, user)
			e.wantCert(t, mon, notAfter, "R11")
		})
	}
}

// A rolled-back batch must leave nothing behind, in Postgres or in memory, and its retry must warn.
func TestCertWarningSurvivesAFailedCommit(t *testing.T) {
	e := newEnv(t)
	mon, user := e.newMonitor(t, 2)
	ch := e.channel(t, user, "SLACK", true, false)
	e.policy(t, mon, ch, user, "CERT_EXPIRY")
	now := testNow()
	notAfter := now.Add(10 * day)
	l := e.certLeader(t, now)
	entries := withCert(roundEntries(mon, sched(1), true), notAfter, "R11")

	// A stale owner breaks the outbox foreign key, as for a guest's monitor that just moved to an account.
	stale := l.configs[mon]
	stale.UserID = "00000000-0000-4000-8000-000000000001"
	l.configs[mon] = stale
	var items []item
	for _, m := range messages(t, entries...) {
		en, err := decode(m)
		if err != nil {
			t.Fatal(err)
		}
		items = append(items, item{m, en})
	}
	if _, _, err := l.attempt(context.Background(), items); err == nil {
		t.Fatal("fixture: the commit should fail")
	}
	if len(l.warned) != 0 {
		t.Fatalf("remembered a warning that was rolled back: %v", l.warned)
	}
	if n := e.count(t, `SELECT count(*) FROM rounds WHERE monitor_id = $1`, mon); n != 0 {
		t.Fatal("the round was saved without its warning")
	}
	e.wantKeys(t, user)

	if !l.rebuild(context.Background(), 0) { // as process does after a failed attempt
		t.Fatal("rebuild failed")
	}
	l.feed(t, entries...)
	e.wantKeys(t, user, certKeys(mon, notAfter, 14, ch)...)
	if len(l.warned) != 1 {
		t.Fatalf("warned = %v", l.warned)
	}
}

func TestCertWarningNudgesTheNotifier(t *testing.T) {
	e := newEnv(t)
	mon, user := e.newMonitor(t, 2)
	e.policy(t, mon, e.channel(t, user, "SLACK", true, false), user, "CERT_EXPIRY")
	ctx := context.Background()
	sub := e.rdb.Subscribe(ctx, pipeline.OutboxEvents)
	t.Cleanup(func() { _ = sub.Close() })
	if _, err := sub.Receive(ctx); err != nil {
		t.Fatal(err)
	}
	now := testNow()
	l := e.certLeader(t, now)
	l.feed(t, withCert(roundEntries(mon, sched(1), true), now.Add(10*day), "R11")...)
	select {
	case <-sub.Channel():
	case <-time.After(5 * time.Second):
		t.Fatal("no nudge")
	}
}

func TestRenewedCertificateStartsAgain(t *testing.T) {
	e := newEnv(t)
	mon, user := e.newMonitor(t, 2)
	ch := e.channel(t, user, "SLACK", true, false)
	e.policy(t, mon, ch, user, "CERT_EXPIRY")
	now := testNow()
	old, renewed := now.Add(10*day), now.Add(89*day)
	l := e.certLeader(t, now)
	l.feed(t, withCert(roundEntries(mon, sched(1), true), old, "Old CA")...)
	l.feed(t, withCert(roundEntries(mon, sched(3), true), renewed, "")...)
	e.wantCert(t, mon, renewed, "") // not the old certificate's issuer
	e.wantKeys(t, user, certKeys(mon, old, 14, ch)...)

	// A round that arrives after a newer one changes nothing.
	l.feed(t, withCert(roundEntries(mon, sched(2), true), old.Add(-8*day), "Old CA")...)
	e.waitClosed(t, mon, sched(2))
	e.wantCert(t, mon, renewed, "")
	e.wantKeys(t, user, certKeys(mon, old, 14, ch)...)

	l.now = renewed.Add(-14 * day)
	l.feed(t, withCert(roundEntries(mon, sched(4), true), renewed, "New CA")...)
	e.wantCert(t, mon, renewed, "New CA")
	e.wantKeys(t, user, append(certKeys(mon, old, 14, ch), certKeys(mon, renewed, 14, ch)...)...)
}

func TestFailedRoundKeepsCertificate(t *testing.T) {
	e := newEnv(t)
	mon, _ := e.newMonitor(t, 2)
	now := testNow()
	notAfter := now.Add(60 * day)
	l := e.certLeader(t, now)
	l.feed(t, withCert(roundEntries(mon, sched(1), true), notAfter, "R11")...)
	l.feed(t, roundEntries(mon, sched(2), false)...)
	if _, _, v := e.storedCert(t, mon); v != "DOWN" {
		t.Fatalf("fixture: verdict %s, want DOWN", v)
	}
	e.wantCert(t, mon, notAfter, "R11")
}

// Votes restored after a failover have no certificate: that round stores none, and the next one warns.
func TestRestoredRoundHasNoCertificate(t *testing.T) {
	e := newEnv(t)
	mon, user := e.newMonitor(t, 2)
	ch := e.channel(t, user, "SLACK", true, false)
	e.policy(t, mon, ch, user, "CERT_EXPIRY")
	now := testNow()
	notAfter := now.Add(10 * day)
	votes := withCert(roundEntries(mon, sched(1), true), notAfter, "R11")
	e.certLeader(t, now).feed(t, votes[:2]...)

	l := e.certLeader(t, now) // failover
	l.feed(t, streamVote(mon, sched(1), "sin", true))
	e.waitClosed(t, mon, sched(1))
	if na, _, v := e.storedCert(t, mon); na != nil || v != "UP" {
		t.Fatalf("certificate %v, verdict %s", na, v)
	}
	e.wantKeys(t, user)
	l.feed(t, withCert(roundEntries(mon, sched(2), true), notAfter, "R11")...)
	e.wantKeys(t, user, certKeys(mon, notAfter, 14, ch)...)
}
