package scheduler

import (
	"context"
	"fmt"
	"log/slog"
	"slices"
	"sync"
	"testing"
	"time"

	"go.opentelemetry.io/otel/attribute"
	"google.golang.org/protobuf/proto"
	"pgregory.net/rapid"

	"github.com/amh1k/keepalive-monitoring/pkg/kapb"
)

const (
	hourS = 3600.0
	dayS  = 24 * hourS
)

// periodJob was pinged at hbT0 and has no grace: its deadlines are hbT0 + n × periodS.
func periodJob(id string, periodS int) Heartbeat {
	h := minuteJob(id)
	h.PeriodS, h.GraceS = periodS, 0
	return h
}

// outage blames every window that touches one of the gaps, given in seconds after hbT0.
func outage(gaps ...[2]float64) func(Span) bool {
	return func(w Span) bool {
		return slices.ContainsFunc(gaps, func(g [2]float64) bool { return w.overlaps(Span{after(g[0]), after(g[1])}) })
	}
}

// walk polls every step seconds from..to.
func (r *hbRun) walk(from, to, step float64) {
	for s := from; s <= to; s += step {
		r.at(s)
	}
}

func TestLaterMissEntryShape(t *testing.T) {
	deadline, at := after(90), after(3690)
	ms := at.UnixMilli()
	want := &kapb.ResultEntry{
		Result: &kapb.CheckResult{RoundId: fmt.Sprintf("m1:%d", ms), MonitorId: "m1", Region: "hb", ProbeId: "scheduler",
			ScheduledAtMs: ms, StartedAtMs: deadline.UnixMilli(), ErrorClass: "HEARTBEAT_MISSED"},
		ExpectedRegions: []string{"hb"}, Quorum: 1, DeadlineMs: ms, ReceivedAtMs: ms,
		Source: kapb.ResultEntry_SOURCE_HEARTBEAT_MISSED,
	}
	if got := LaterMissEntry("m1", deadline, at); !proto.Equal(got, want) {
		t.Fatalf("got %v\nwant %v", got, want)
	}
}

func TestSecondLookTimes(t *testing.T) {
	for _, c := range []struct {
		name        string
		h           Heartbeat
		deadline    time.Time
		first, step time.Duration // 0: no second look
		last        time.Duration // the last attempt, after the deadline
	}{
		{"just below an hour", periodJob("a", 3599), after(3599), 0, 0, 0},
		{"an hour", periodJob("a", 3600), after(3600), 30 * time.Minute, 450 * time.Second, 3150 * time.Second},
		{"two hours", periodJob("a", 7200), after(7200), time.Hour, 15 * time.Minute, 105 * time.Minute},
		{"30 days", periodJob("a", 30*86400), after(30 * dayS), time.Hour, 15 * time.Minute, 720*time.Hour - 15*time.Minute},
		// The night of 28 March 2027 has 23 hours, that of 31 October 25.
		{"a short day", cronJob("a", "0 3 * * *", "Europe/Berlin", utc("2027-03-20 02:00:00"), 0), utc("2027-03-27 02:00:00"),
			time.Hour, 15 * time.Minute, 23*time.Hour - 15*time.Minute},
		{"a long day", cronJob("a", "0 3 * * *", "Europe/Berlin", utc("2027-10-20 01:00:00"), 0), utc("2027-10-30 01:00:00"),
			time.Hour, 15 * time.Minute, 25*time.Hour - 15*time.Minute},
		{"within the working day", cronJob("a", "*/5 9-17 * * *", "UTC", utc("2027-01-04 09:00:00"), 60), utc("2027-01-04 09:06:00"), 0, 0, 0},
		{"the last run of the day", cronJob("a", "*/5 9-17 * * *", "UTC", utc("2027-01-04 09:00:00"), 60), utc("2027-01-04 17:56:00"),
			time.Hour, 15 * time.Minute, 15 * time.Hour},
	} {
		l, ok := c.h.lookAgain(c.deadline)
		if ok != (c.first != 0) {
			t.Errorf("%s: ok %v", c.name, ok)
		}
		if !ok {
			continue
		}
		at, last := l.first(), time.Time{}
		for more := true; more; {
			last = at
			at, more = l.after(at)
		}
		if l.first().Sub(c.deadline) != c.first || l.step != c.step || last.Sub(c.deadline) != c.last {
			t.Errorf("%s: first %s, step %s, last %s", c.name, l.first().Sub(c.deadline), l.step, last.Sub(c.deadline))
		}
	}
}

func TestSecondLookProperty(t *testing.T) {
	exprs := []string{"0 * * * *", "30 2 * * *", "15 1-3 * * *", "*/5 9-17 * * *", "0 0 * * 0", "0 5 31 * *"}
	zones := []string{"UTC", "Europe/Berlin", "America/New_York", "Africa/Cairo"}
	rapid.Check(t, func(rt *rapid.T) {
		ping := time.UnixMicro(rapid.Int64Range(1.8e15, 1.84e15).Draw(rt, "ping"))
		h := Heartbeat{MonitorID: "a", GraceS: rapid.IntRange(0, 86_400).Draw(rt, "grace"), ArmedAt: ping.Add(-time.Hour), LastPingAt: &ping}
		if rapid.Bool().Draw(rt, "cron") {
			h.CronExpr, h.Timezone = rapid.SampledFrom(exprs).Draw(rt, "expr"), rapid.SampledFrom(zones).Draw(rt, "zone")
		} else {
			h.PeriodS = rapid.IntRange(60, 2_592_000).Draw(rt, "period")
		}
		d, _, _ := h.NextMiss(ping.Add(time.Duration(rapid.Int64Range(0, 10*86_400_000).Draw(rt, "ms")) * time.Millisecond))
		next, _, _ := h.NextMiss(d)
		l, ok := h.lookAgain(d)
		if ok != (next.Sub(d) >= time.Hour) {
			rt.Fatalf("%s to the next deadline: %v", next.Sub(d), ok)
		}
		if ok {
			if !l.first().After(d) || l.step < time.Minute || l.wait > time.Hour {
				rt.Fatalf("look %+v", l)
			}
			prev := d
			for at, more := l.first(), true; more; at, more = l.after(at) {
				if !at.After(prev) || !at.Before(next) || at.Nanosecond()%int(time.Millisecond) != 0 {
					rt.Fatalf("attempt %v after %v, next deadline %v", at, prev, next)
				}
				prev = at
			}
		}
		// A stored deadline never comes back: after a later ping or re-arm every deadline is later.
		later := d.Add(time.Duration(rapid.Int64Range(0, 86_400_000).Draw(rt, "later")) * time.Millisecond)
		pinged, armed := h, h
		pinged.LastPingAt, armed.ArmedAt = &later, later
		for _, o := range []Heartbeat{pinged, armed} {
			if first, _, ok := o.NextMiss(time.Time{}); !ok || !first.After(d) {
				rt.Fatalf("deadline %v again after %v", first, later)
			}
		}
	})
}

func TestUnjudgedRunIsJudgedAgain(t *testing.T) {
	const d = dayS // the deadline of a daily job
	for _, c := range []struct {
		name string
		gaps [][2]float64
		want []string // until just before the next deadline
	}{
		{"a gap at the deadline", [][2]float64{{d - 5, d - 1}}, []string{"gap@86400", "miss@90000"}},
		{"it ends at the deadline", [][2]float64{{d - 5, d}}, []string{"gap@86400", "miss@90900"}},
		{"it ends just after the first window begins", [][2]float64{{d - 5, d + 1}}, []string{"gap@86400", "miss@90900"}},
		{"it ends just before the second window begins", [][2]float64{{d - 5, d + 899}}, []string{"gap@86400", "miss@90900"}},
		{"it ends just after the second window begins", [][2]float64{{d - 5, d + 901}}, []string{"gap@86400", "miss@91800"}},
		{"two hours long", [][2]float64{{d - 5, d + 7200}}, []string{"gap@86400", "miss@98100"}}, // the window of d + 10800 touches its end
		{"a second gap in the healthy hour", [][2]float64{{d - 5, d - 1}, {d + 3500, d + 3510}}, []string{"gap@86400", "miss@93600"}},
	} {
		t.Run(c.name, func(t *testing.T) {
			r := newHBRun(t, hbStore(periodJob("a", 86400)), 1)
			r.blames = outage(c.gaps...)
			r.at(1)
			r.walk(d+2, 2*d, 50)
			r.want(c.want...)
			e := r.sink.all()[1]
			if ms := after(d).UnixMilli(); e.GetResult().GetStartedAtMs() != ms {
				t.Fatalf("started at %d, want the deadline %d", e.GetResult().GetStartedAtMs(), ms)
			}
			r.at(2*d + 2) // the next run is judged as usual
			r.want(append(c.want, "miss@172800")...)
		})
	}
}

func TestSecondLookNeedsHealthUntilTheNextDeadline(t *testing.T) {
	var gaps [][2]float64
	for s := dayS - 10; s < 2*dayS+10; s += 3000 {
		gaps = append(gaps, [2]float64{s, s + 5})
	}
	r := newHBRun(t, hbStore(periodJob("a", 86400)), 1)
	r.blames = outage(gaps...)
	r.at(1)
	r.walk(dayS+2, 2*dayS, 100)
	r.want("gap@86400")
	r.blames = outage([2]float64{2*dayS - 1, 2*dayS - 1})
	r.walk(2*dayS+2, 3*dayS, 100) // the next run gets its own second look
	r.want("gap@86400", "gap@172800", "miss@176400")
}

func TestFrequentJobGetsNoSecondLook(t *testing.T) {
	r := newHBRun(t, hbStore(periodJob("a", 3599)), 1)
	r.blames = outage([2]float64{3598, 3598})
	r.at(1)
	r.walk(3601, 7190, 30)
	r.want("gap@3599")
	if r.store.unjudged != 0 {
		t.Fatal("stored as unjudged")
	}

	r = newHBRun(t, hbStore(periodJob("a", 3600)), 1)
	r.blames = outage([2]float64{3598, 3598})
	r.at(1)
	r.walk(3602, 7190, 30)
	r.want("gap@3600", "miss@5400")
}

func TestSecondLookAsksWithTheRealIngest(t *testing.T) {
	g := NewIngest(IngestConfig{Wait: 20 * time.Millisecond}, nil)
	g.restore(after(-60), okAt(after(-60)), nil)
	r := newHBRun(t, hbStore(periodJob("a", 7200)), 1)
	r.blames = func(w Span) bool { return g.Blames(context.Background(), w) }
	for s := -50.0; s < 14000; s += 10 {
		g.record(after(s), after(s+0.1), s < 7190 || s > 7300) // down until 7310.1
		if s > 0 {
			r.at(s)
		}
	}
	// 10800 needs 7200 .. 10800 without a gap, 11700 needs 8100 .. 11700.
	r.want("gap@7200", "miss@11700")

	// Without a check that started after the attempt it waits, and doesn't blame the job.
	r = newHBRun(t, hbStore(periodJob("a", 7200)), 1)
	r.at(1)
	r.blames = func(Span) bool { return true }
	r.at(7202)
	r.blames = func(w Span) bool { return g.Blames(context.Background(), w) }
	g.started, g.gaps, g.lastOK, g.down = after(10799), nil, after(10799), false
	r.at(10802)
	r.want("gap@7200")
}

func TestPingEndsTheSecondLook(t *testing.T) {
	start := func() *hbRun {
		r := newHBRun(t, hbStore(periodJob("a", 86400)), 1)
		r.blames = outage([2]float64{dayS - 1, dayS - 1})
		r.at(1)
		r.at(dayS + 2)
		r.want("gap@86400")
		return r
	}
	r := start()
	r.store.ping("a", after(dayS+1800), true)
	r.walk(dayS+1801, 2*dayS, 100)
	r.want("gap@86400", "ping@88200")

	// The ping comes after the poll, before the verdict is published.
	r = start()
	r.blames = func(Span) bool { r.store.ping("a", after(dayS+3601), true); return false }
	r.at(dayS + 3602)
	r.want("gap@86400")
	r.at(dayS + 3604)
	r.want("gap@86400", "ping@90001")

	// The ping comes before the deadline is stored as unjudged.
	r = newHBRun(t, hbStore(periodJob("a", 86400)), 1)
	r.at(1)
	r.blames = func(Span) bool { r.store.ping("a", after(dayS+1), true); return true }
	r.at(dayS + 2)
	r.at(dayS + 4)
	r.at(dayS + 3700)
	r.want("ping@86401")
	if r.store.rows["a"].UnjudgedAt != nil {
		t.Fatal("stored for a run that has a ping")
	}
}

func TestChangeEndsTheSecondLook(t *testing.T) {
	armed := func(s *fakeHBStore, f func(h *Heartbeat)) {
		h := s.rows["a"]
		h.ArmedAt = after(dayS + 100)
		f(&h)
		s.rows["a"] = h
	}
	for name, change := range map[string]func(s *fakeHBStore){
		"paused or deleted": func(s *fakeHBStore) { delete(s.rows, "a") },
		"resumed":           func(s *fakeHBStore) { armed(s, func(*Heartbeat) {}) },
		"another period":    func(s *fakeHBStore) { armed(s, func(h *Heartbeat) { h.PeriodS = 43200 }) },
		"another grace":     func(s *fakeHBStore) { armed(s, func(h *Heartbeat) { h.GraceS = 60 }) },
		"an expression":     func(s *fakeHBStore) { armed(s, func(h *Heartbeat) { h.PeriodS, h.CronExpr = 0, "0 0 * * *" }) },
	} {
		for _, event := range []bool{true, false} { // an event can be lost
			t.Run(fmt.Sprintf("%s, event %v", name, event), func(t *testing.T) {
				r := newHBRun(t, hbStore(periodJob("a", 86400)), 1)
				r.blames = outage([2]float64{dayS - 1, dayS - 1})
				r.at(1)
				r.at(dayS + 2)
				change(r.store)
				if event {
					r.b.reloadOne("a")
				}
				r.walk(dayS+102, dayS+5*hourS, 100)
				r.want("gap@86400")
			})
		}
	}
}

func TestTakeoverDuringASecondLook(t *testing.T) {
	gap := outage([2]float64{dayS - 1, dayS + 10})
	first := func(until float64) *hbRun {
		r := newHBRun(t, hbStore(periodJob("a", 86400)), 1)
		r.blames = gap
		r.at(1)
		r.walk(dayS+2, until, 100)
		return r
	}
	whole := first(dayS + 3*hourS)
	whole.want("gap@86400", "miss@90900")

	for name, until := range map[string]float64{"between the unjudged round and the attempt": dayS + 1000, "after it was reported": dayS + 2*hourS} {
		for _, late := range []float64{5, 600, 4 * hourS, 20 * hourS} {
			t.Run(fmt.Sprintf("%s, %g s later", name, late), func(t *testing.T) {
				one := first(until)
				two := newHBRun(t, one.store, until+late)
				two.blames = gap
				two.walk(until+late, max(until+late, dayS+2*hourS)+10, 100)
				two.at(max(until+late, dayS+2*hourS) + 11)
				got := two.sink.all()
				if len(got) != 2 || !proto.Equal(got[0], whole.sink.all()[0]) || !proto.Equal(got[1], whole.sink.all()[1]) {
					t.Fatalf("second leader published %v", got)
				}
			})
		}
	}

	t.Run("before the unjudged round was published", func(t *testing.T) {
		one := first(1)
		h := one.store.rows["a"]
		h.UnjudgedAt = ptr(after(dayS)) // stored, then the leader died
		one.store.rows["a"] = h
		two := newHBRun(t, one.store, dayS+20)
		two.blames = gap
		two.walk(dayS+20, dayS+3*hourS, 100)
		two.want("gap@86400", "miss@90900")
	})

	t.Run("Redis lost the gaps", func(t *testing.T) {
		one := first(dayS + 1000)
		two := newHBRun(t, one.store, dayS+1010)
		two.walk(dayS+1010, dayS+3*hourS, 100)
		two.want("gap@86400", "miss@90000") // never a miss at the deadline as well
	})

	t.Run("after the next deadline", func(t *testing.T) {
		one := first(dayS + 1000)
		two := newHBRun(t, one.store, 2*dayS+10)
		two.at(2*dayS + 10)
		two.want("miss@172800")
	})
}

func TestStallDuringASecondLook(t *testing.T) {
	start := func() *hbRun {
		r := newHBRun(t, hbStore(periodJob("a", 86400)), 1)
		r.blames = outage([2]float64{dayS - 1, dayS + 5000})
		r.at(1)
		r.at(dayS + 2)
		return r
	}
	r := start()
	r.at(dayS + 10*hourS) // every attempt since, in one poll: the first clean one is d + 9000
	r.want("gap@86400", "miss@95400")

	// All attempts so far are unclean: the next one is the first after now.
	r = start()
	r.at(dayS + 7000)
	if it := r.b.byID["a"]; !it.due.Equal(after(dayS + 7200)) {
		t.Fatalf("next attempt %v", it.due)
	}

	r = start()
	r.at(4*dayS + 10) // only the latest deadline counts
	r.want("gap@86400", "miss@345600")
}

func TestDatabaseErrorsDuringASecondLook(t *testing.T) {
	r := newHBRun(t, hbStore(periodJob("a", 86400)), 1)
	r.blames = outage([2]float64{dayS - 1, dayS - 1})
	r.at(1)
	r.store.unjudgedErr = true
	r.at(dayS + 2)
	r.want() // not published before it is stored
	r.store.unjudgedErr = false
	r.at(dayS + 4)
	r.want("gap@86400")
	r.blames = func(Span) bool { r.store.down = true; return false }
	r.at(dayS + 3602)
	r.want("gap@86400")
	r.store.down = false
	r.blames = outage()
	r.at(dayS + 3700)
	r.want("gap@86400", "miss@90000")

	// The deadline was stored although the answer was lost: a second answer doesn't change it.
	r = newHBRun(t, hbStore(periodJob("a", 86400)), 1)
	r.at(1)
	r.blames = func(Span) bool {
		h := r.store.rows["a"]
		h.UnjudgedAt = ptr(after(dayS))
		r.store.rows["a"] = h
		return false
	}
	r.at(dayS + 2)
	r.want("gap@86400")
}

func TestSecondLookMetrics(t *testing.T) {
	met, collect := newTestMetrics(t)
	r := newHBRun(t, hbStore(periodJob("a", 86400)), 1)
	r.b.metrics = met
	r.blames = outage([2]float64{dayS - 1, dayS + 3000})
	r.at(1)
	r.walk(dayS+2, dayS+3*hourS, 100)
	two := newHBRun(t, r.store, dayS+3*hourS+10) // publishes both again
	two.b.metrics, two.blames = met, func(Span) bool { return true }
	two.at(dayS + 3*hourS + 10)
	two.want("gap@86400")
	rm := collect()
	for _, result := range []string{"missed", "ingest_gap"} {
		if n := sumValue(t, rm, "heartbeat_misses_total", attribute.String("result", result)); n != 1 {
			t.Errorf("%s %d", result, n)
		}
	}
}

func TestFailureBeforeASuccessIsPublished(t *testing.T) {
	r := newHBRun(t, hbStore(periodJob("a", 86400)), 1)
	r.at(1)
	h := r.store.rows["a"]
	h.LastRunMs = ptr(int32(700))
	r.store.rows["a"] = h
	r.store.ping("a", after(10), false)
	r.store.ping("a", after(11), true)
	h = r.store.rows["a"]
	h.LastRunMs, h.FailedRunMs = ptr(int32(5)), ptr(int32(700))
	r.store.rows["a"] = h
	r.at(12)
	r.want("ping@10", "ping@11")
	es := r.sink.all()
	if a, b := es[0].GetResult(), es[1].GetResult(); a.GetOk() || a.GetErrorClass() != ErrorHeartbeatFailed || a.GetTimings().GetTotalMs() != 700 ||
		!b.GetOk() || b.GetTimings().GetTotalMs() != 5 {
		t.Fatalf("entries %v", es)
	}
	r.at(14)
	r.want("ping@10", "ping@11")

	// Neither was confirmed: a rewind sends both again.
	h = r.store.rows["a"]
	h.PublishedAt = h.ProcessedAt
	r.store.rows["a"] = h
	r.at(16)
	r.want("ping@10", "ping@11", "ping@10", "ping@11")

	// The failure was confirmed: only the success goes again.
	h = r.store.rows["a"]
	h.ProcessedAt = ptr(after(10))
	h.PublishedAt = h.ProcessedAt
	r.store.rows["a"] = h
	r.at(18)
	r.want("ping@10", "ping@11", "ping@10", "ping@11", "ping@11")
}

// A leader can die between "published" and the stream. The success would then confirm itself, and the
// failure would never be sent again: so it goes along until it is confirmed.
func TestUnconfirmedFailureGoesAlong(t *testing.T) {
	r := newHBRun(t, hbStore(periodJob("a", 86400)), 1)
	r.at(1)
	r.store.ping("a", after(10), false)
	r.at(11)
	r.want("ping@10")
	r.store.ping("a", after(12), true) // published, not confirmed
	r.at(13)
	r.want("ping@10", "ping@10", "ping@12")

	r = newHBRun(t, hbStore(periodJob("a", 86400)), 1)
	r.at(1)
	r.store.ping("a", after(10), false)
	r.at(11)
	h := r.store.rows["a"]
	h.ProcessedAt = ptr(after(10))
	r.store.rows["a"] = h
	r.store.ping("a", after(12), true)
	r.at(13)
	r.want("ping@10", "ping@12")
}

func TestFailureDuringAPauseIsNotPublished(t *testing.T) {
	r := newHBRun(t, hbStore(periodJob("a", 86400)), 1)
	r.at(1)
	row := r.store.rows["a"]
	delete(r.store.rows, "a") // paused
	r.b.reloadOne("a")
	r.at(3)
	r.store.rows["a"] = row
	r.store.ping("a", after(10), false)
	r.store.ping("a", after(11), true)
	h := r.store.rows["a"]
	h.ArmedAt, h.PublishedAt, h.ProcessedAt = after(20), h.LastPingAt, h.LastPingAt // rearm
	r.store.rows["a"] = h
	r.b.reloadOne("a")
	r.at(21)
	r.at(23)
	r.want()
}

func TestFailureIsPublishedBeforeAMiss(t *testing.T) {
	r := newHBRun(t, hbStore(minuteJob("a")), 1)
	r.store.ping("a", after(-1), false)
	r.store.ping("a", after(0), true)
	r.at(1)
	r.blames = func(Span) bool { // rewound while the deadline is judged
		h := r.store.rows["a"]
		h.PublishedAt, h.ProcessedAt, h.FailedAt = nil, nil, ptr(after(-1))
		r.store.rows["a"] = h
		return false
	}
	r.at(92)
	r.want("ping@-1", "ping@0", "miss@90")
}

// hangingStore answers a query only when its context ends, while hang is set.
type hangingStore struct {
	HeartbeatStore
	mu    sync.Mutex
	hang  bool
	polls int
	loads int
}

func (s *hangingStore) wait(ctx context.Context) error {
	s.mu.Lock()
	hang := s.hang
	s.mu.Unlock()
	if hang {
		<-ctx.Done()
		return ctx.Err()
	}
	return nil
}

func (s *hangingStore) count() (polls, loads int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.polls, s.loads
}

func (s *hangingStore) RewindPublished(ctx context.Context) (int64, error) { return 0, s.wait(ctx) }
func (s *hangingStore) LoadHeartbeats(ctx context.Context) ([]Heartbeat, error) {
	s.mu.Lock()
	s.loads++
	s.mu.Unlock()
	return nil, s.wait(ctx)
}
func (s *hangingStore) LoadHeartbeat(ctx context.Context, _ string) (Heartbeat, bool, error) {
	return Heartbeat{}, false, s.wait(ctx)
}
func (s *hangingStore) UnpublishedPings(ctx context.Context) ([]Heartbeat, error) {
	s.mu.Lock()
	s.polls++
	s.mu.Unlock()
	return nil, s.wait(ctx)
}

func TestHandingOverNeverWaits(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	st := &hangingStore{hang: true}
	b := newHeartbeats(ctx, st, &sink{}, 2*time.Second, nil, slog.New(slog.DiscardHandler))
	done := make(chan struct{})
	go func() { b.run(time.Hour); close(done) }()
	time.Sleep(20 * time.Millisecond) // the first poll hangs
	start := time.Now()
	for i := range 3 * maxReloads {
		b.postNudge(`{"monitorId":"a"}`)
		b.postReload(fmt.Sprint(i))
		b.postResync()
	}
	if d := time.Since(start); d > time.Second {
		t.Fatalf("handing over took %s", d)
	}
	b.inbox.mu.Lock()
	if len(b.inbox.payloads) > maxNudges || len(b.inbox.reloads) > maxReloads || !b.inbox.all || !b.inbox.nudged || !b.inbox.resync {
		t.Errorf("inbox: %d nudges, %d reloads, all %v", len(b.inbox.payloads), len(b.inbox.reloads), b.inbox.all)
	}
	b.inbox.mu.Unlock()
	cancel()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("still running after its leadership")
	}
}

func TestNudgeLeadsToAPollSoon(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	st := &hangingStore{}
	b := newHeartbeats(ctx, st, &sink{}, 2*time.Second, nil, slog.New(slog.DiscardHandler))
	done := make(chan struct{})
	go func() { b.run(time.Hour); close(done) }()
	eventually(t, 5*time.Second, "the first poll", func() bool { p, _ := st.count(); return p == 1 })
	start := time.Now()
	for range 5 { // gathered into one poll
		b.postNudge(`{"monitorId":"a"}`)
	}
	eventually(t, 5*time.Second, "the nudged poll", func() bool { p, _ := st.count(); return p == 2 })
	if d := time.Since(start); d < nudgeDelay || d > time.Second {
		t.Fatalf("polled after %s", d)
	}
	b.postResync()
	b.postNudge(`{"monitorId":"a"}`)
	eventually(t, 5*time.Second, "the reload", func() bool { _, l := st.count(); return l == 2 })
	cancel()
	<-done
}

// The tests below need Postgres and Redis.

func TestStoreKeepsFailuresAndUnjudgedDeadlines(t *testing.T) {
	f := newFixture(t)
	st := &Store{Pool: f.pool}
	ctx := context.Background()
	id, pingAt := f.insertHeartbeat(86400, 0, time.Minute)
	failedAt := pingAt.Add(-time.Second)
	f.exec(`UPDATE heartbeats SET failed_ping_at = $2, failed_run_ms = 700, published_ping_at = NULL, processed_ping_at = NULL
	        WHERE monitor_id = $1`, id, failedAt)
	load := func() Heartbeat {
		t.Helper()
		h, found, err := st.LoadHeartbeat(ctx, id)
		if err != nil || !found {
			t.Fatalf("found %v: %v", found, err)
		}
		return h
	}
	h := load()
	if !h.owesFailure() || !h.FailedAt.Equal(failedAt) || h.FailedRunMs == nil || *h.FailedRunMs != 700 || h.UnjudgedAt != nil {
		t.Fatalf("heartbeat %+v", h)
	}
	deadline := pingAt.Add(24 * time.Hour)
	mark := func(h Heartbeat, want bool) {
		t.Helper()
		if ok, err := st.MarkUnjudged(ctx, h, deadline); err != nil || ok != want {
			t.Fatalf("marked %v: %v, want %v", ok, err, want)
		}
	}
	pinged, armed := h, h
	pinged.LastPingAt, armed.ArmedAt = ptr(pingAt.Add(-time.Millisecond)), h.ArmedAt.Add(-time.Millisecond)
	mark(pinged, false)
	mark(armed, false)
	if load().UnjudgedAt != nil {
		t.Fatal("stored for a row that changed")
	}
	mark(h, true)
	if h := load(); !h.unjudged(deadline) {
		t.Fatalf("unjudged_at %v, want %v", h.UnjudgedAt, deadline)
	}
}

func TestLeaderPublishesTheFailureFirst(t *testing.T) {
	f := newFixture(t)
	id, pingAt := f.insertHeartbeat(86400, 300, time.Minute)
	f.exec(`UPDATE heartbeats SET failed_ping_at = $2, published_ping_at = NULL, processed_ping_at = NULL WHERE monitor_id = $1`,
		id, pingAt.Add(-time.Second))
	f.lead(f.hbConfig())
	eventually(t, 10*time.Second, "both pings", func() bool { return len(f.hbEntries(id)) >= 2 })
	es := f.hbEntries(id)
	if a, b := es[0].e.GetResult(), es[1].e.GetResult(); len(es) != 2 || a.GetOk() || !b.GetOk() ||
		a.GetScheduledAtMs() != pingAt.UnixMilli()-1000 || b.GetScheduledAtMs() != pingAt.UnixMilli() {
		t.Fatalf("entries %v", es)
	}
}

// The deadline was 80 minutes ago. The database says that it wasn't judged; Redis has no gap for it.
func TestLeaderLooksAgainAfterTakeover(t *testing.T) {
	f := newFixture(t)
	id, pingAt := f.insertHeartbeat(86400, 0, 24*time.Hour+80*time.Minute)
	deadline := pingAt.Add(24 * time.Hour)
	f.exec(`UPDATE heartbeats SET unjudged_at = $2 WHERE monitor_id = $1`, id, deadline)
	f.lead(f.hbConfig())
	eventually(t, 15*time.Second, "both rounds", func() bool { return len(f.hbEntries(id)) >= 2 })
	es := f.hbEntries(id)
	if es[0].e.GetSource() != kapb.ResultEntry_SOURCE_PROBE_UNAVAILABLE || es[0].e.GetResult().GetScheduledAtMs() != deadline.UnixMilli() {
		t.Fatalf("first entry %v", es[0].e)
	}
	r := es[1].e.GetResult()
	if es[1].e.GetSource() != kapb.ResultEntry_SOURCE_HEARTBEAT_MISSED || r.GetStartedAtMs() != deadline.UnixMilli() ||
		r.GetScheduledAtMs() != deadline.Add(time.Hour).UnixMilli() {
		t.Fatalf("second entry %v", es[1].e)
	}
}

func TestHangingHeartbeatQueriesDoNotDelayChecks(t *testing.T) {
	f := newFixture(t)
	id := idWithSlot(time.Now(), 30, 2*time.Second, 3*time.Second)
	f.insertMonitor(id, 30)
	cfg := f.hbConfig()
	cfg.HeartbeatPoll = 10 * time.Millisecond
	s := f.service(cfg, f.pool)
	s.beats = &hangingStore{hang: true}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { s.Lead(ctx); close(done) }()
	t.Cleanup(func() { cancel(); <-done })
	var es []*kapb.ResultEntry
	eventually(t, 6*time.Second, "the check", func() bool { es = f.entries(id); return len(es) >= len(testRegions) })
	for _, e := range es {
		if late := e.GetDispatchedAtMs() - e.GetResult().GetScheduledAtMs(); late > 1500 { // the tick is 1 s
			t.Fatalf("dispatched %d ms after its slot", late)
		}
	}
	cancel()
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("Lead didn't return")
	}
}
