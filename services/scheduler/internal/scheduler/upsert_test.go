package scheduler

import (
	"testing"
	"time"
)

// A connected app may lower an interval without a mail to the user, so a lower one must never put a check off.
func TestLowerIntervalNeverPutsACheckOff(t *testing.T) {
	now := time.Date(2026, 12, 27, 10, 0, 0, 0, time.UTC)
	r := &leaderRun{schedule: NewSchedule()}
	m := Monitor{ID: "3f1c2b1e-6f0a-4c39-9d3e-0f6f1f1f1f1f", IntervalS: 3600}
	r.upsertChanged(m, now)
	due := r.schedule.byID[m.ID].next
	for range 200 {
		m.IntervalS--
		r.upsertChanged(m, now)
		if next := r.schedule.byID[m.ID].next; next.After(due) {
			t.Fatalf("interval %d s: the check due at %s was put off to %s", m.IntervalS, due, next)
		} else {
			due = next
		}
	}
	if got := r.schedule.PopDue(due); len(got) != 1 || !got[0].ScheduledAt.Equal(due) {
		t.Fatalf("PopDue(%s) = %v, want that slot once", due, got)
	}
}
