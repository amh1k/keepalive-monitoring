package chaos

import (
	"container/list"
	"sync"
	"time"
)

const maxTracked = 10_000

// idleTracker remembers when each id was last requested (an LRU of at most maxTracked ids), so a
// "sleepy" target can act like a server that scaled to zero.
type idleTracker struct {
	mu    sync.Mutex
	max   int
	order *list.List // front = most recent; values are ids
	seen  map[string]*list.Element
	at    map[string]time.Time
}

func newIdleTracker(max int) *idleTracker {
	return &idleTracker{max: max, order: list.New(), seen: map[string]*list.Element{}, at: map[string]time.Time{}}
}

// touch records a request for id at now and reports whether it comes after idleAfter of silence
// (or is the first one seen).
func (t *idleTracker) touch(id string, now time.Time, idleAfter time.Duration) (cold bool) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if el, ok := t.seen[id]; ok {
		cold = now.Sub(t.at[id]) > idleAfter
		t.order.MoveToFront(el)
	} else {
		cold = true
		t.seen[id] = t.order.PushFront(id)
		if t.order.Len() > t.max {
			old := t.order.Back()
			t.order.Remove(old)
			delete(t.seen, old.Value.(string))
			delete(t.at, old.Value.(string))
		}
	}
	t.at[id] = now
	return cold
}
