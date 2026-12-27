package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"slices"
	"testing"
	"time"
)

func newTestFleet(t *testing.T, latency string) *fleet {
	t.Helper()
	l, err := ParseLatency(latency)
	if err != nil {
		t.Fatal(err)
	}
	return newFleet(l, 1)
}

func check(ctx context.Context, f *fleet, host, region string) int {
	req := httptest.NewRequest("GET", "http://"+host+"/", nil).WithContext(ctx)
	req.Header.Set("X-Keepalive-Region", region)
	rec := httptest.NewRecorder()
	f.ServeHTTP(rec, req)
	return rec.Code
}

func control(t *testing.T, f *fleet, method, target string, out any) int {
	t.Helper()
	rec := httptest.NewRecorder()
	f.control().ServeHTTP(rec, httptest.NewRequest(method, target, nil))
	if out != nil {
		if err := json.Unmarshal(rec.Body.Bytes(), out); err != nil {
			t.Fatalf("%s %s: %v", method, target, err)
		}
	}
	return rec.Code
}

type logBody struct {
	Checks []Check `json:"checks"`
}

func TestModesPerHost(t *testing.T) {
	f := newTestFleet(t, "fixed:0")
	var set struct{ At time.Time }
	control(t, f, "POST", "/mode?hosts=h0001,h0002&mode=down", &set)
	if set.At.IsZero() {
		t.Fatal("no time for the change")
	}
	ctx := t.Context()
	for host, want := range map[string]int{"h0001.fleet:8080": 503, "H0002.fleet": 503, "h0003.fleet:8080": 200} {
		if got := check(ctx, f, host, "fra"); got != want {
			t.Errorf("%s: %d, want %d", host, got, want)
		}
	}
	control(t, f, "POST", "/mode?hosts=h0001&mode=up", nil)
	var modes map[string]string
	control(t, f, "GET", "/mode", &modes)
	if len(modes) != 1 || modes["h0002"] != "down" || check(ctx, f, "h0001.fleet", "fra") != 200 {
		t.Fatalf("modes %v", modes)
	}
	control(t, f, "POST", "/mode?hosts=*&mode=down", nil)
	if check(ctx, f, "h0009.fleet", "fra") != 503 {
		t.Fatal("hosts=* did not reach every host")
	}
	for _, q := range []string{"?hosts=h0001&mode=broken", "?hosts=h0001&mode=slow:x", "?mode=down", "?hosts=h0001"} {
		if code := control(t, f, "POST", "/mode"+q, nil); code != http.StatusBadRequest {
			t.Errorf("%s: %d", q, code)
		}
	}
}

func TestLog(t *testing.T) {
	f := newTestFleet(t, "fixed:0")
	check(t.Context(), f, "h0001.fleet:8080", "fra")
	control(t, f, "POST", "/mode?hosts=h0001&mode=down", nil)
	check(t.Context(), f, "h0001.fleet:8080", "iad")
	var got logBody
	control(t, f, "GET", "/log", &got)
	if len(got.Checks) != 2 {
		t.Fatalf("%+v", got)
	}
	a, b := got.Checks[0], got.Checks[1]
	if a.Host != "h0001" || a.Region != "fra" || a.Status != 200 || a.Mode != "up" || b.Region != "iad" || b.Status != 503 || b.Mode != "down" || b.At.Before(a.At) {
		t.Fatalf("%+v", got)
	}
	control(t, f, "GET", "/log?after=1", &got)
	if len(got.Checks) != 1 || got.Checks[0].Seq != 2 {
		t.Fatalf("after: %+v", got)
	}
	control(t, f, "DELETE", "/log", nil)
	control(t, f, "GET", "/log", &got)
	if len(got.Checks) != 0 {
		t.Fatal("not cleared")
	}
}

// A check is recorded when it arrives, and one whose caller gave up keeps status 0.
func TestSlowAndAbandoned(t *testing.T) {
	f := newTestFleet(t, "fixed:0")
	control(t, f, "POST", "/mode?hosts=h0001&mode=slow:60", nil)
	start := time.Now()
	if code := check(t.Context(), f, "h0001.fleet", "fra"); code != 200 || time.Since(start) < 60*time.Millisecond {
		t.Fatalf("%d after %v", code, time.Since(start))
	}
	control(t, f, "POST", "/mode?hosts=h0001&mode=slow:60000", nil)
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan struct{})
	go func() { check(ctx, f, "h0001.fleet", "sin"); close(done) }()
	var got logBody
	for deadline := time.Now().Add(5 * time.Second); len(got.Checks) < 2; time.Sleep(time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("not recorded on arrival")
		}
		control(t, f, "GET", "/log", &got)
	}
	cancel()
	<-done
	control(t, f, "GET", "/log", &got)
	if got.Checks[1].Status != 0 || got.Checks[1].Region != "sin" {
		t.Fatalf("%+v", got.Checks[1])
	}
}

func TestLatency(t *testing.T) {
	for _, bad := range []string{"", "fixed", "fixed:-1", "uniform:1", "lognormal:80:x", "normal:1:2", "fixed:NaN"} {
		if _, err := ParseLatency(bad); err == nil {
			t.Errorf("%q accepted", bad)
		}
	}
	u, _ := ParseLatency("uniform:20:40")
	l, _ := ParseLatency("lognormal:80:0.5")
	var ms []float64
	for n := range 2001 {
		if d := u.Sample(7, "h0001", n); d < 20*time.Millisecond || d > 40*time.Millisecond {
			t.Fatalf("uniform: %v", d)
		}
		ms = append(ms, float64(l.Sample(7, "h0001", n).Milliseconds()))
	}
	slices.Sort(ms)
	if med := ms[1000]; med < 74 || med > 86 {
		t.Errorf("lognormal median %v, want about 80", med)
	}
	if l.Sample(7, "h0001", 3) != l.Sample(7, "h0001", 3) {
		t.Error("the same seed, host and number gave two latencies")
	}
	if l.Sample(7, "h0001", 3) == l.Sample(8, "h0001", 3) || l.Sample(7, "h0001", 3) == l.Sample(7, "h0002", 3) {
		t.Error("seed or host is ignored")
	}
}
