package scheduler

import (
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	"google.golang.org/protobuf/proto"
	"pgregory.net/rapid"

	"github.com/amh1k/keepalive-monitoring/pkg/kapb"
)

func plan(t testing.TB, expr, zone string) *cronPlan {
	t.Helper()
	p := newCronPlan(expr, zone)
	if p.problem != "" {
		t.Fatalf("%q in %s: %s", expr, zone, p.problem)
	}
	return p
}

func utc(s string) time.Time {
	v, err := time.Parse("2006-01-02 15:04:05", s)
	if err != nil {
		panic(err)
	}
	return v
}

func TestNextExpected(t *testing.T) {
	for _, c := range []struct {
		name, expr, zone, after string
		want                    []string // UTC
	}{
		// 28 March 2027: 02:00 +01 becomes 03:00 +02, so 02:30 doesn't exist and that day has no run.
		{"daily, spring", "30 2 * * *", "Europe/Berlin", "2027-03-26 12:00:00",
			[]string{"2027-03-27 01:30", "2027-03-29 00:30"}},
		{"hourly, spring", "30 * * * *", "Europe/Berlin", "2027-03-27 23:45:00",
			[]string{"2027-03-28 00:30", "2027-03-28 01:30", "2027-03-28 02:30"}},
		// 31 October 2027: 03:00 +02 becomes 02:00 +01, so 02:30 comes twice and only the first counts.
		{"daily, autumn", "30 2 * * *", "Europe/Berlin", "2027-10-30 12:00:00",
			[]string{"2027-10-31 00:30", "2027-11-01 01:30"}},
		{"hourly, autumn", "30 * * * *", "Europe/Berlin", "2027-10-30 23:45:00",
			[]string{"2027-10-31 00:30", "2027-10-31 02:30"}},
		{"hourly, autumn, from inside the repeated hour", "30 * * * *", "Europe/Berlin", "2027-10-31 01:10:00",
			[]string{"2027-10-31 02:30"}},
		{"daily, New York, spring", "30 2 * * *", "America/New_York", "2027-03-13 12:00:00",
			[]string{"2027-03-15 06:30"}},
		{"daily, New York, autumn", "30 1 * * *", "America/New_York", "2027-11-07 00:00:00",
			[]string{"2027-11-07 05:30", "2027-11-08 06:30"}},
		// Midnight doesn't exist on 30 April 2027 in Cairo.
		{"weekly on a day without midnight", "0 9 * * 5", "Africa/Cairo", "2027-04-29 12:00:00",
			[]string{"2027-04-30 06:00", "2027-05-07 06:00"}},
		{"the 31st", "0 0 31 * *", "UTC", "2027-01-31 00:00:00", []string{"2027-03-31 00:00", "2027-05-31 00:00"}},
		{"the last day of February", "0 0 28 2 *", "UTC", "2027-03-01 00:00:00", []string{"2028-02-28 00:00", "2029-02-28 00:00"}},
		{"names", "0 6 * jan MON", "UTC", "2027-01-01 00:00:00", []string{"2027-01-04 06:00"}},
	} {
		p, at := plan(t, c.expr, c.zone), utc(c.after)
		for _, want := range c.want {
			at = p.next(at)
			if got := at.UTC().Format("2006-01-02 15:04"); got != want {
				t.Errorf("%s: %s, want %s", c.name, got, want)
				break
			}
		}
	}
}

func cronJob(id, expr, zone string, ping time.Time, graceS int) Heartbeat {
	return Heartbeat{MonitorID: id, CronExpr: expr, Timezone: zone, GraceS: graceS, ArmedAt: ping.Add(-time.Hour),
		LastPingAt: &ping, LastPingOK: true, PublishedAt: &ping, ProcessedAt: &ping}
}

// The same clock changes with the plain function, for ordinary zones.
func TestNextExpectedSkipsOnlyTheSecondPass(t *testing.T) {
	loc := plan(t, "* * * * *", "Europe/Berlin").zone
	for expr, want := range map[string]int{"30 2 * * *": 1, "30 * * * *": 24, "*/10 * * * *": 144} {
		p, n := plan(t, expr, "Europe/Berlin"), 0
		end := time.Date(2027, 11, 1, 0, 0, 0, 0, loc)
		for at := nextExpected(p.schedule, time.Date(2027, 10, 30, 23, 59, 59, 0, loc)); at.Before(end); at = nextExpected(p.schedule, at) {
			n++
		}
		if n != want { // that day has 25 hours
			t.Errorf("%s: %d runs, want %d", expr, n, want)
		}
	}
}

func TestPingJustBeforeItsTimeIsThatRun(t *testing.T) {
	for ping, want := range map[string]string{
		"2026-12-22 02:59:58": "2026-12-23 03:00:00", // a clock 2 s fast
		"2026-12-22 02:59:00": "2026-12-23 03:00:00",
		"2026-12-22 02:58:59": "2026-12-22 03:00:00",
		"2026-12-22 03:00:00": "2026-12-23 03:00:00",
		"2026-12-22 03:04:00": "2026-12-23 03:00:00",
	} {
		h := cronJob("a", "0 3 * * *", "UTC", utc(ping), 300)
		deadline, expected, ok := h.NextMiss(utc(ping))
		if !ok || !expected.Equal(utc(want)) || !deadline.Equal(utc(want).Add(5*time.Minute)) {
			t.Errorf("ping %s: expected %v, deadline %v, %v", ping, expected.UTC(), deadline.UTC(), ok)
		}
	}
	// The same minute counts from armed_at.
	h := cronJob("a", "0 3 * * *", "UTC", utc("2026-12-21 03:00:00"), 0)
	h.ArmedAt = utc("2026-12-22 02:59:58")
	if d, _, _ := h.NextMiss(h.ArmedAt); !d.Equal(utc("2026-12-23 03:00:00")) {
		t.Errorf("armed just before: %v", d.UTC())
	}
}

func TestScheduleErrors(t *testing.T) {
	for _, c := range []struct{ expr, zone, want string }{
		{"0 3 * * 7", "UTC", "Sunday is 0"},
		{"0 0 L * *", "UTC", "day of the month"},
		{"@daily", "UTC", "five fields"},
		{"TZ=UTC 0 3 * * *", "UTC", "five fields"},
		{"TZ=UTC", "UTC", "five fields"}, // the parser alone panics on it
		{"TZ=UTC * * * *", "UTC", "letters, digits"},
		{"0 3 * *", "UTC", "five fields"},
		{"", "UTC", "five fields"},
		{"60 3 * * *", "UTC", "minute"},
		{"*/0 3 * * *", "UTC", "minute"},
		{", 3 * * *", "UTC", "minute"}, // the parser accepts it as "no minute at all"
		{"1,,2 3 * * *", "UTC", "minute"},
		{"0 24 * * *", "UTC", "hour"},
		{"0 3 0 * *", "UTC", "day of the month"},
		{"0 3 * foo *", "UTC", "month"},
		{"0 3 99999999999999999999 * *", "UTC", "day of the month"},
		{"0 0 30 2 *", "UTC", "never runs"},
		{"0 0 31 2,4,6 *", "UTC", "never runs"},
		{"0 0 29 2 *", "UTC", "every 366 days"},
		{"0 3 * * *", "Mars/Olympus", "time zone"},
		{"0 3 * * *", "Local", "time zone"},
		{"0 3 * * *", "../etc/passwd", "time zone"},
	} {
		p := newCronPlan(c.expr, c.zone)
		if !strings.Contains(p.problem, c.want) || len(p.problem) > 200 {
			t.Errorf("%q in %q: %q, want %q", c.expr, c.zone, p.problem, c.want)
		}
		h := cronJob("a", c.expr, c.zone, hbT0, 0)
		if _, _, ok := h.NextMiss(hbT0); ok && c.expr != "" {
			t.Errorf("%q in %q has a deadline", c.expr, c.zone)
		}
	}
	for _, expr := range []string{"* * * * *", "0 0 1 1 *", "0 0 29 * *", "0 0 28,29 2 *", "0 0 29 2 1", "59 23 31 12 *", "0 0 * 2 SUN",
		"*/5 9-17 * * mon-fri", "0 3 * * 0"} {
		plan(t, expr, "America/New_York")
	}
}

// A schedule error is stored once, stops the deadline but not the pings, and leaves other jobs alone.
func TestScheduleErrorIsStoredOnceAndCleared(t *testing.T) {
	bad := cronJob("bad", "0 3 * * 7", "UTC", hbT0, 0)
	r := newHBRun(t, hbStore(bad, minuteJob("a")), 1)
	r.at(1)
	if d := r.store.due["bad"]; !d.At.IsZero() || !strings.Contains(d.Error, "Sunday is 0") || !d.ArmedAt.Equal(bad.ArmedAt) {
		t.Fatalf("due %+v", d)
	}
	r.at(92)
	r.want("miss@90")
	writes := r.store.dueWrites["bad"]
	for s := 94.0; s < 140; s += 2 {
		r.at(s)
	}
	if n := r.store.dueWrites["bad"]; n != writes || writes != 1 {
		t.Fatalf("stored %d times", n)
	}
	r.store.ping("bad", after(141), false)
	r.at(142)
	r.want("miss@90", "ping@141")

	h := r.store.rows["bad"]
	h.CronExpr, h.ArmedAt = "* * * * *", after(143)
	r.store.rows["bad"] = h
	r.b.reloadOne("bad") // the API's event
	r.at(144)
	if d := r.store.due["bad"]; d.Error != "" || !d.At.Equal(after(240)) { // armed 143 + 60 = 203, then the next minute
		t.Fatalf("due %+v", d)
	}
	h.CronExpr, h.ArmedAt = "0 0 30 2 *", after(145)
	r.store.rows["bad"] = h
	r.b.reloadOne("bad")
	r.at(146)
	if d := r.store.due["bad"]; !d.At.IsZero() || !strings.Contains(d.Error, "never runs") {
		t.Fatalf("due %+v", d)
	}
	if _, ok := r.b.byID["bad"]; ok {
		t.Fatal("still has a deadline")
	}
}

// The web app waits for this answer after saving, before any ping.
func TestCronAnswersBeforeTheFirstPing(t *testing.T) {
	h := cronJob("a", "0 4 * * *", "Europe/Berlin", hbT0, 300)
	h.LastPingAt, h.PublishedAt, h.ProcessedAt = nil, nil, nil
	r := newHBRun(t, hbStore(h), 1)
	r.at(1)
	if d := r.store.due["a"]; !d.At.Equal(hbT0.Add(24*time.Hour)) || d.Error != "" { // hbT0 is 04:00 in Berlin
		t.Fatalf("due %+v", d)
	}
	r.at(5 * 86400)
	r.want()
}

func TestCronMissesRepeat(t *testing.T) {
	r := newHBRun(t, hbStore(cronJob("a", "*/2 * * * *", "UTC", hbT0, 30)), 1)
	for s := 1.0; s < 400; s += 2 {
		r.at(s)
	}
	r.want("miss@150", "miss@270", "miss@390")
	if d := r.store.due["a"]; !d.At.Equal(after(480)) { // before the grace
		t.Fatalf("due %+v", d)
	}
}

func TestCronMissIsDeterministicAfterTakeover(t *testing.T) {
	ping := utc("2027-10-29 01:07:03").Add(123_456 * time.Microsecond)
	h := cronJob("a", "30 2 * * *", "Europe/Berlin", ping, 90)
	secs := func(at time.Time) float64 { return at.Sub(hbT0).Seconds() }
	run := func(from, to time.Time) []*kapb.ResultEntry {
		r := newHBRun(t, hbStore(h), secs(from))
		for at := from; at.Before(to); at = at.Add(7 * time.Minute) {
			r.at(secs(at))
		}
		return r.sink.all()
	}
	end := ping.Add(5 * 24 * time.Hour)
	one := run(ping, end)
	var got []string
	for _, e := range one {
		got = append(got, time.UnixMilli(e.GetResult().GetScheduledAtMs()).UTC().Format("01-02 15:04:05"))
	}
	if want := []string{"10-30 00:31:30", "10-31 00:31:30", "11-01 01:31:30", "11-02 01:31:30"}; !slices.Equal(got, want) {
		t.Fatalf("misses %v, want %v", got, want)
	}
	// A leader that starts at any time publishes the latest miss again, then the same ones.
	for i := range one {
		for _, late := range []time.Duration{3 * time.Second, 45 * time.Minute, 13 * time.Hour} {
			two := run(time.UnixMilli(one[i].GetResult().GetScheduledAtMs()).Add(late), end)
			if len(two) != len(one)-i {
				t.Fatalf("takeover %s after miss %d: %d misses", late, i, len(two))
			}
			for k, e := range two {
				if !proto.Equal(e, one[i+k]) {
					t.Fatalf("takeover %s after miss %d: got %v, want %v", late, i, e, one[i+k])
				}
			}
		}
	}
}

// Jumping to a time gives the same runs as stepping from the ping: miss n is the n-th expected time.
func TestCronMissProperty(t *testing.T) {
	exprs := []string{"* * * * *", "*/7 * * * *", "0 * * * *", "30 2 * * *", "15 1-3 * * *", "0 0 * * 0", "0 5 31 * *", "* 3 1 * *"}
	zones := []string{"UTC", "Europe/Berlin", "America/New_York", "Asia/Kolkata", "Africa/Cairo", "America/Santiago"}
	rapid.Check(t, func(rt *rapid.T) {
		expr, zone := rapid.SampledFrom(exprs).Draw(rt, "expr"), rapid.SampledFrom(zones).Draw(rt, "zone")
		p := plan(t, expr, zone)
		ping := time.UnixMilli(rapid.Int64Range(1.8e12, 1.84e12).Draw(rt, "ping"))
		grace := rapid.IntRange(0, 86_400).Draw(rt, "grace")
		h := cronJob("a", expr, zone, ping, grace)
		at := ping.Add(time.Duration(rapid.Int64Range(-1000, 3*86_400_000).Draw(rt, "ms")) * time.Millisecond)
		var last time.Time
		next := p.next(ping.Add(time.Minute))
		for !next.Add(time.Duration(grace) * time.Second).After(at) {
			last, next = next, p.next(next)
		}
		d, expected, ok := h.NextMiss(at)
		if !ok || !expected.Equal(next) || !d.Equal(next.Add(time.Duration(grace)*time.Second)) {
			rt.Fatalf("next %v (expected %v, %v), stepping gives %v", d, expected, ok, next)
		}
		got, passed := h.lastMiss(at)
		if passed != !last.IsZero() || passed && !got.Equal(last.Add(time.Duration(grace)*time.Second)) {
			rt.Fatalf("last %v %v, stepping gives %v", got, passed, last)
		}
	})
}

// stepCounter counts how often a schedule is asked.
type stepCounter struct {
	*cronPlan
	n int
}

func (c *stepCounter) Next(t time.Time) time.Time { c.n++; return c.cronPlan.schedule.Next(t) }

func TestCronWorkIsBounded(t *testing.T) {
	now := utc("2036-06-15 12:00:30")
	for _, expr := range []string{"* * * * *", "* 3 * * *", "* * * 1 *", "0 0 1 1 *"} {
		c := &stepCounter{cronPlan: plan(t, expr, "Europe/Berlin")}
		h := cronJob("a", expr, "Europe/Berlin", utc("2026-01-01 00:00:00"), 60) // silent for ten years
		h.cron = &cronPlan{schedule: c, zone: c.zone}
		if _, ok := h.lastMiss(now); !ok {
			t.Fatalf("%s: no miss", expr)
		}
		if _, _, ok := h.NextMiss(now); !ok {
			t.Fatalf("%s: no next miss", expr)
		}
		if c.n > 100 { // stepping would take up to five million
			t.Errorf("%s: %d steps for ten years", expr, c.n)
		}
	}
	// Expressions that never run are refused without a long search.
	start := time.Now()
	for range 100 {
		newCronPlan(", 3 * * *", "UTC")
		newCronPlan("0 , * * *", "UTC")
		newCronPlan("0 0 30 2 *", "UTC")
	}
	if d := time.Since(start); d > 2*time.Second {
		t.Errorf("300 refusals took %s", d)
	}
}

// Every start within three days of a clock change gives what reading the clock minute by minute gives.
func TestCronAgainstTheClock(t *testing.T) {
	exprs := map[string]func(w time.Time) bool{
		"0 9 * * 5":  func(w time.Time) bool { return w.Weekday() == time.Friday && w.Hour() == 9 && w.Minute() == 0 },
		"30 0 * * *": func(w time.Time) bool { return w.Hour() == 0 && w.Minute() == 30 },
		"30 * * * *": func(w time.Time) bool { return w.Minute() == 30 },
		"15 2 * * 0": func(w time.Time) bool { return w.Weekday() == time.Sunday && w.Hour() == 2 && w.Minute() == 15 },
		"0 5 5 9 *":  func(w time.Time) bool { return w.Month() == 9 && w.Day() == 5 && w.Hour() == 5 && w.Minute() == 0 },
	}
	for _, zone := range []string{"Africa/Cairo", "Asia/Beirut", "America/Havana", "America/Santiago", "Europe/Berlin", "America/New_York",
		"Africa/Casablanca", "Atlantic/Azores"} {
		loc, err := time.LoadLocation(zone)
		if err != nil {
			t.Fatal(err)
		}
		_, change := time.Date(2027, 1, 1, 0, 0, 0, 0, loc).ZoneBounds()
		for ; change.Year() == 2027; _, change = change.ZoneBounds() {
			from := change.Add(-72 * time.Hour)
			for expr, match := range exprs {
				// The expected times of the week, leaving out the second pass of a repeated hour.
				var want []time.Time
				for m := from.Add(time.Minute); m.Before(from.Add(7 * 24 * time.Hour)); m = m.Add(time.Minute) {
					if match(m) && m.Add(-time.Hour).Hour() != m.Hour() {
						want = append(want, m)
					}
				}
				p := plan(t, expr, zone)
				for at := from; at.Before(from.Add(6 * 24 * time.Hour)); at = at.Add(20 * time.Minute) {
					for len(want) > 0 && !want[0].After(at) {
						want = want[1:]
					}
					got := p.next(at)
					if len(want) == 0 {
						if got.Before(from.Add(7 * 24 * time.Hour)) {
							t.Fatalf("%s in %s from %v: %v, want none that week", expr, zone, at, got)
						}
					} else if !got.Equal(want[0]) {
						t.Fatalf("%s in %s from %v: %v, want %v", expr, zone, at, got, want[0])
					}
				}
			}
		}
	}
}

func FuzzCronPlan(f *testing.F) {
	for _, s := range []string{"0 3 * * *", "TZ=", "@every 1s", "1-,2 */9 * * *", "* * 29 2 *", ", , , , ,", "*/18446744073709551615 * * * *"} {
		f.Add(s)
	}
	f.Fuzz(func(t *testing.T, expr string) {
		p := newCronPlan(expr, "Europe/Berlin")
		if p.problem == "" && p.next(hbT0).IsZero() {
			t.Fatalf("%q was accepted and never runs", expr)
		}
	})
}

func TestGapLeadForCron(t *testing.T) {
	for _, c := range []struct {
		name string
		gap  Span
		want string
	}{
		// Expected at 03:01:00 (60), deadline 90: the window starts a minute before the expected time.
		{"a gap in the window", Span{after(-10), after(0)}, "gap@90"},
		{"a gap at the deadline", Span{after(90), after(95)}, "gap@90"},
		{"a gap before the window", Span{after(-20), after(-0.001)}, "miss@90"},
	} {
		t.Run(c.name, func(t *testing.T) {
			r := newHBRun(t, hbStore(cronJob("a", "* * * * *", "UTC", after(-60), 30)), -59)
			r.b.now = func() time.Time { return r.clock }
			h := r.store.rows["a"]
			h.LastPingAt = ptr(after(-30)) // + 1 minute = 30, so the next expected run is 60
			h.PublishedAt = h.LastPingAt
			r.store.rows["a"] = h
			r.at(1)
			r.blames = func(w Span) bool {
				if !w.From.Equal(after(0)) || !w.To.Equal(after(90)) {
					t.Fatalf("window %v", w)
				}
				return w.overlaps(c.gap)
			}
			r.at(92)
			r.want(c.want)
		})
	}
	// A monthly job has the same minute: a schedule names its time, a period doesn't.
	r := newHBRun(t, hbStore(cronJob("a", "0 3 22 * *", "UTC", utc("2026-11-22 03:00:01"), 0)), -100)
	r.at(-100)
	r.clock = after(3)
	r.b.poll()
	jobs := r.queued()
	if len(jobs) != 1 || !jobs[0].window.From.Equal(after(-60)) || !jobs[0].window.To.Equal(after(0)) {
		t.Fatalf("jobs %v", fmt.Sprint(jobs))
	}
}

func TestCronChangedWhileAMissWaits(t *testing.T) {
	for name, change := range map[string]func(h *Heartbeat){
		"another expression": func(h *Heartbeat) { h.CronExpr = "0 9 * * *" },
		"another zone":       func(h *Heartbeat) { h.CronExpr, h.Timezone = "30 3 * * *", "Asia/Kolkata" },
		"a period":           func(h *Heartbeat) { h.CronExpr, h.PeriodS = "", 3600 },
		"an invalid one":     func(h *Heartbeat) { h.CronExpr = "nonsense" },
	} {
		t.Run(name, func(t *testing.T) {
			r := newHBRun(t, hbStore(cronJob("a", "* * * * *", "UTC", hbT0, 0)), 1)
			r.at(1)
			r.blames = func(Span) bool {
				h := r.store.rows["a"]
				change(&h)
				h.ArmedAt = after(121)
				r.store.rows["a"] = h
				return false
			}
			r.at(122)
			r.at(124)
			r.want()
		})
	}
}
