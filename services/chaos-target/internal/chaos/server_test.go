package chaos

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/redis/go-redis/v9"

	"github.com/amh1k/keepalive-monitoring/pkg/dbtest"
	"github.com/amh1k/keepalive-monitoring/pkg/pipeline"
)

const sid = "5b0c3f0e-1d2a-4c3b-8e4f-6a7b8c9d0e1f"

type fixedModes map[string]string

func (f fixedModes) Mode(_ context.Context, id string) (Mode, error) { return ParseMode(f[id]) }

type errModes struct{}

func (errModes) Mode(context.Context, string) (Mode, error) { return Mode{}, errors.New("redis down") }

type fakeClock struct {
	mu    sync.Mutex
	now   time.Time
	slept []time.Duration
}

func (c *fakeClock) Now() time.Time { c.mu.Lock(); defer c.mu.Unlock(); return c.now }
func (c *fakeClock) Sleep(ctx context.Context, d time.Duration) error {
	c.mu.Lock()
	c.slept = append(c.slept, d)
	c.mu.Unlock()
	return ctx.Err()
}
func (c *fakeClock) advance(d time.Duration) { c.mu.Lock(); c.now = c.now.Add(d); c.mu.Unlock() }
func (c *fakeClock) take() []time.Duration {
	c.mu.Lock()
	defer c.mu.Unlock()
	s := c.slept
	c.slept = nil
	return s
}

func newClock() *fakeClock { return &fakeClock{now: time.Date(2026, 12, 22, 10, 0, 0, 0, time.UTC)} }

func do(t *testing.T, h http.Handler, path, region string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest("GET", path, nil)
	if region != "" {
		req.Header.Set(RegionHeader, region)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func TestHealthyByDefault(t *testing.T) {
	h := NewHandler(Config{Modes: fixedModes{}})
	rec := do(t, h, "/t/"+sid, "fra")
	if rec.Code != 200 || rec.Body.String() != "ok healthy\n" {
		t.Fatalf("%d %q", rec.Code, rec.Body.String())
	}
	for _, m := range []string{"HEAD", "POST"} {
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest(m, "/t/"+sid, nil))
		if rec.Code != 200 {
			t.Fatalf("%s: %d", m, rec.Code)
		}
	}
}

func TestDownAll(t *testing.T) {
	h := NewHandler(Config{Modes: fixedModes{sid: "down_all"}})
	for _, r := range []string{"fra", "iad", "sin", ""} {
		rec := do(t, h, "/t/"+sid, r)
		if rec.Code != 503 || rec.Body.String() != "simulated outage\n" {
			t.Fatalf("%q: %d %q", r, rec.Code, rec.Body.String())
		}
	}
}

func TestDownRegion(t *testing.T) {
	h := NewHandler(Config{Modes: fixedModes{sid: "down_region:sin"}})
	want := map[string]int{"sin": 503, "fra": 200, "iad": 200, "": 200}
	for r, code := range want {
		if got := do(t, h, "/t/"+sid, r).Code; got != code {
			t.Fatalf("%q: %d, want %d", r, got, code)
		}
	}
}

func TestSlowWaits(t *testing.T) {
	c := newClock()
	h := NewHandler(Config{Modes: fixedModes{sid: "slow:1500"}, Now: c.Now, Sleep: c.Sleep})
	rec := do(t, h, "/t/"+sid, "fra")
	if rec.Code != 200 || rec.Body.String() != "ok slow:1500\n" {
		t.Fatalf("%d %q", rec.Code, rec.Body.String())
	}
	if s := c.take(); len(s) != 1 || s[0] != 1500*time.Millisecond {
		t.Fatalf("slept %v", s)
	}

	// A cancelled request returns without the full wait (real sleep).
	real := NewHandler(Config{Modes: fixedModes{sid: "slow:10000"}})
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	start := time.Now()
	real.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest("GET", "/t/"+sid, nil).WithContext(ctx))
	if d := time.Since(start); d > 2*time.Second {
		t.Fatalf("waited %v after cancel", d)
	}
}

func TestFlakyFailsOneRegionPerSlot(t *testing.T) {
	base := time.Date(2026, 12, 22, 0, 0, 0, 0, time.UTC)
	const slots = 20_000
	failed := 0
	for i := 0; i < slots; i++ {
		at := base.Add(time.Duration(i) * 10 * time.Second)
		n := 0
		for _, r := range Regions {
			if FlakyFails(sid, r, 30, at) {
				n++
			}
			if FlakyFails(sid, r, 30, at) != FlakyFails(sid, r, 30, at.Add(9*time.Second)) {
				t.Fatalf("slot %d: answer changed within the slot", i)
			}
			if FlakyFails(sid, r, 0, at) {
				t.Fatal("pct 0 failed")
			}
		}
		if n > 1 {
			t.Fatalf("slot %d failed %d regions", i, n)
		}
		failed += n
	}
	share := float64(failed) / slots
	if share < 0.28 || share > 0.32 {
		t.Fatalf("share of failing slots %.3f, want 0.30 ± 0.02", share)
	}

	// Through the handler: the same region fails for the whole slot.
	c := newClock()
	h := NewHandler(Config{Modes: fixedModes{sid: "flaky:100"}, Now: c.Now})
	fails := 0
	for _, r := range Regions {
		if do(t, h, "/t/"+sid, r).Code == 503 {
			fails++
		}
	}
	if fails != 1 {
		t.Fatalf("flaky:100 failed %d regions in one slot", fails)
	}
}

func TestSleepyColdStartAfterIdle(t *testing.T) {
	c := newClock()
	h := NewHandler(Config{Modes: fixedModes{}, Now: c.Now, Sleep: c.Sleep, Rand: func() float64 { return 0.5 }})
	a, b := "/sleepy/"+sid, "/sleepy/6c1d4e2f-3a4b-4c5d-9e6f-7a8b9c0d1e2f"
	check := func(path string, wantWait bool) {
		t.Helper()
		if rec := do(t, h, path, "fra"); rec.Code != 200 || rec.Body.String() != "ok sleepy\n" {
			t.Fatalf("%d %q", rec.Code, rec.Body.String())
		}
		s := c.take()
		if wantWait {
			if len(s) != 1 || s[0] < 2*time.Second || s[0] > 4*time.Second {
				t.Fatalf("%s: slept %v, want one wait in [2s, 4s]", path, s)
			}
		} else if len(s) != 0 {
			t.Fatalf("%s: slept %v, want none", path, s)
		}
	}
	check(a, true)
	c.advance(30 * time.Second)
	check(a, false)
	check(b, true) // ids are independent
	c.advance(61 * time.Second)
	check(a, true)

	// The tracker forgets the oldest id past 10,000.
	tr := newIdleTracker(maxTracked)
	now := c.Now()
	tr.touch("first", now, time.Minute)
	for i := 0; i < maxTracked; i++ {
		tr.touch(fmt.Sprint("id-", i), now, time.Minute)
	}
	if !tr.touch("first", now, time.Minute) {
		t.Fatal("the oldest id was not forgotten")
	}
	if tr.touch("id-9999", now, time.Minute) {
		t.Fatal("a recent id was forgotten")
	}
}

func TestModeFromRedis(t *testing.T) {
	rdb := dbtest.Redis(t)
	id := "7d2e5f3a-4b5c-4d6e-8f7a-" + fmt.Sprintf("%012d", time.Now().UnixNano()%1_000_000_000_000)
	key := pipeline.ChaosKey(id)
	t.Cleanup(func() { rdb.Del(context.Background(), key) })
	h := NewHandler(Config{Modes: RedisModes(rdb, 200*time.Millisecond)})
	ctx := context.Background()
	if err := rdb.Set(ctx, key, "down_all", time.Minute).Err(); err != nil {
		t.Fatal(err)
	}
	if code := do(t, h, "/t/"+id, "fra").Code; code != 503 {
		t.Fatalf("after SET: %d", code)
	}
	rdb.Del(ctx, key)
	if code := do(t, h, "/t/"+id, "fra").Code; code != 200 {
		t.Fatalf("after DEL: %d", code)
	}

	var logs bytes.Buffer
	down := redis.NewClient(&redis.Options{Addr: "127.0.0.1:1", MaxRetries: -1})
	t.Cleanup(func() { _ = down.Close() })
	h = NewHandler(Config{Modes: RedisModes(down, 200*time.Millisecond), Log: slog.New(slog.NewJSONHandler(&logs, nil))})
	for i := 0; i < 3; i++ {
		if code := do(t, h, "/t/"+id, "fra").Code; code != 200 {
			t.Fatalf("Redis down: %d", code)
		}
	}
	if n := strings.Count(logs.String(), `"level":"WARN"`); n != 1 {
		t.Fatalf("%d warn lines, want 1: %s", n, logs.String())
	}
}

func TestModeErrorServesHealthy(t *testing.T) {
	if code := do(t, NewHandler(Config{Modes: errModes{}}), "/t/"+sid, "sin").Code; code != 200 {
		t.Fatalf("%d", code)
	}
}

func TestEveryResponseIsUncacheable(t *testing.T) {
	h := NewHandler(Config{Modes: fixedModes{sid: "down_all"}})
	for path, code := range map[string]int{"/healthz": 200, "/t/" + sid: 503, "/nope": 404, "/sleepy/x": 404} {
		rec := do(t, h, path, "")
		if rec.Code != code {
			t.Fatalf("%s: %d, want %d", path, rec.Code, code)
		}
		if rec.Header().Get("Cache-Control") != "no-store" || rec.Header().Get("X-Robots-Tag") != "noindex" {
			t.Fatalf("%s: headers %v", path, rec.Header())
		}
	}
	if do(t, NewHandler(Config{Modes: fixedModes{}}), "/t/"+sid, "").Header().Get("Cache-Control") != "no-store" {
		t.Fatal("200 is cacheable")
	}
}

func TestRejectsBadPaths(t *testing.T) {
	h := NewHandler(Config{Modes: fixedModes{}})
	for _, p := range []string{"/t/not-a-uuid", "/", "/t/", "/t/" + sid + "/x", "/sleepy/"} {
		if code := do(t, h, p, "").Code; code != 404 {
			t.Fatalf("%s: %d", p, code)
		}
	}
}
