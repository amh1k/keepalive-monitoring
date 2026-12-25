package scheduler

import (
	"testing"
	"time"

	"pgregory.net/rapid"
)

func TestEachSlotIsSentExactlyOnce(t *testing.T) {
	rapid.Check(t, func(rt *rapid.T) {
		ivS := rapid.Int32Range(30, 3600).Draw(rt, "interval")
		tick := time.Duration(rapid.IntRange(1, 20).Draw(rt, "tick")) * time.Second
		spans := rapid.IntRange(1, 5).Draw(rt, "spans")
		start := time.UnixMilli(rapid.Int64Range(1.6e12, 1.9e12).Draw(rt, "start")).Truncate(tick)
		m := Monitor{ID: rapid.StringMatching(`[a-f0-9]{8}`).Draw(rt, "id"), IntervalS: ivS}
		iv := m.Interval()
		end := start.Add(time.Duration(spans) * iv)

		s := NewSchedule()
		s.Upsert(m, FirstRun(start, m, 0))
		var got []time.Time
		for now := start; !now.After(end); now = now.Add(tick) {
			for _, d := range s.PopDue(now) {
				got = append(got, d.ScheduledAt)
			}
		}
		var want []time.Time
		for slot := FirstRun(start, m, 0); !slot.After(end); slot = slot.Add(iv) {
			want = append(want, slot)
		}
		// The last tick may be before end: drop slots after it.
		last := start.Add(end.Sub(start) / tick * tick)
		for len(want) > 0 && want[len(want)-1].After(last) {
			want = want[:len(want)-1]
		}
		if len(got) != len(want) {
			rt.Fatalf("got %d slots, want %d", len(got), len(want))
		}
		for i := range got {
			if !got[i].Equal(want[i]) {
				rt.Fatalf("slot %d: got %v want %v", i, got[i], want[i])
			}
		}
	})
}

func TestPopDueSkipsSlotsMissedDuringAStall(t *testing.T) {
	m := Monitor{ID: "m1", IntervalS: 60}
	iv := m.Interval()
	s := NewSchedule()
	first := FirstRun(time.Now(), m, 0)
	s.Upsert(m, first)
	at := first.Add(3*iv + time.Second)
	due := s.PopDue(at)
	if len(due) != 1 || !due[0].ScheduledAt.Equal(first.Add(3*iv)) {
		t.Fatalf("due = %v", due)
	}
	if len(s.PopDue(at)) != 0 {
		t.Fatal("due twice")
	}
	if got := s.PopDue(first.Add(4 * iv)); len(got) != 1 {
		t.Fatalf("next run not at the next slot: %v", got)
	}
}

func TestScheduleUpsertRemoveGet(t *testing.T) {
	s := NewSchedule()
	now := time.Now()
	s.Upsert(Monitor{ID: "a", IntervalS: 60}, now)
	s.Upsert(Monitor{ID: "b", IntervalS: 60}, now)
	s.Upsert(Monitor{ID: "a", IntervalS: 60, ConfigVersion: 2}, now.Add(time.Hour))
	if m, ok := s.Get("a"); !ok || m.ConfigVersion != 2 || s.Len() != 2 {
		t.Fatal("upsert")
	}
	s.Remove("b")
	if _, ok := s.Get("b"); ok || s.Len() != 1 || len(s.PopDue(now)) != 0 {
		t.Fatal("remove")
	}
}
