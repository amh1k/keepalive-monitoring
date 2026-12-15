package scheduler

import (
	"container/heap"
	"time"
)

// Due is one monitor whose slot has come.
type Due struct {
	Monitor     Monitor
	ScheduledAt time.Time
}

type item struct {
	m     Monitor
	next  time.Time
	index int
}

type itemHeap []*item

func (h itemHeap) Len() int { return len(h) }
func (h itemHeap) Less(i, j int) bool {
	if h[i].next.Equal(h[j].next) {
		return h[i].m.ID < h[j].m.ID
	}
	return h[i].next.Before(h[j].next)
}
func (h itemHeap) Swap(i, j int) { h[i], h[j] = h[j], h[i]; h[i].index = i; h[j].index = j }
func (h *itemHeap) Push(x any)   { it := x.(*item); it.index = len(*h); *h = append(*h, it) }
func (h *itemHeap) Pop() any {
	old := *h
	it := old[len(old)-1]
	old[len(old)-1] = nil
	*h = old[:len(old)-1]
	it.index = -1
	return it
}

// Schedule holds every monitor by its next run. It is not safe for concurrent use.
type Schedule struct {
	byID map[string]*item
	h    itemHeap
}

// NewSchedule returns an empty schedule.
func NewSchedule() *Schedule { return &Schedule{byID: map[string]*item{}} }

// Upsert adds or replaces a monitor, to run next at next.
func (s *Schedule) Upsert(m Monitor, next time.Time) {
	if it, ok := s.byID[m.ID]; ok {
		it.m, it.next = m, next
		heap.Fix(&s.h, it.index)
		return
	}
	it := &item{m: m, next: next}
	s.byID[m.ID] = it
	heap.Push(&s.h, it)
}

// Remove drops a monitor; unknown ids are ignored.
func (s *Schedule) Remove(id string) {
	if it, ok := s.byID[id]; ok {
		heap.Remove(&s.h, it.index)
		delete(s.byID, id)
	}
}

// Get returns the monitor with this id.
func (s *Schedule) Get(id string) (Monitor, bool) {
	it, ok := s.byID[id]
	if !ok {
		return Monitor{}, false
	}
	return it.m, true
}

// Len returns the number of monitors.
func (s *Schedule) Len() int { return len(s.h) }

// PopDue returns each monitor due at t once, with its latest slot ≤ t, and moves it to its next slot
// after t. Slots missed during a stall are skipped, not sent in a burst.
func (s *Schedule) PopDue(t time.Time) []Due {
	var out []Due
	for len(s.h) > 0 && !s.h[0].next.After(t) {
		it := s.h[0]
		iv := it.m.Interval()
		slot := SlotAtOrBefore(t, iv, Jitter(it.m.ID, iv))
		if slot.Before(it.next) {
			slot = it.next // an off-grid next run (e.g. set by the caller) still runs once
		}
		out = append(out, Due{Monitor: it.m, ScheduledAt: slot})
		next := SlotAtOrBefore(t, iv, Jitter(it.m.ID, iv)).Add(iv)
		if iv <= 0 {
			next = t.Add(time.Millisecond)
		}
		it.next = next
		heap.Fix(&s.h, 0)
	}
	return out
}
