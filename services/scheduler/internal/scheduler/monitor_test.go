package scheduler

import (
	"crypto/rand"
	"encoding/base64"
	"fmt"
	"testing"
	"time"

	"google.golang.org/protobuf/proto"

	"github.com/amh1k/keepalive-monitoring/pkg/kapb"
	"github.com/amh1k/keepalive-monitoring/pkg/secrets"
)

func uuid() string {
	var b [16]byte
	_, _ = rand.Read(b[:])
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:])
}

func TestJitterIsStableAndSpread(t *testing.T) {
	if Jitter("abc", time.Minute) != Jitter("abc", time.Minute) {
		t.Fatal("jitter not stable")
	}
	buckets := make([]int, 60)
	for range 10000 {
		j := Jitter(uuid(), time.Minute)
		if j < 0 || j >= time.Minute || j%time.Millisecond != 0 {
			t.Fatalf("bad jitter %v", j)
		}
		buckets[j/time.Second]++
	}
	for i, n := range buckets {
		if n < 100 || n > 233 {
			t.Fatalf("bucket %d holds %d", i, n)
		}
	}
}

func TestSlotsAreOnTheGrid(t *testing.T) {
	now := time.Now()
	for _, iv := range []time.Duration{30 * time.Second, time.Minute, time.Hour} {
		for range 100 {
			j := Jitter(uuid(), iv)
			slot := SlotAtOrBefore(now, iv, j)
			if slot.After(now) || now.Sub(slot) >= iv {
				t.Fatalf("slot %v not the latest before %v", slot, now)
			}
			if (slot.UnixMilli()-j.Milliseconds())%iv.Milliseconds() != 0 {
				t.Fatalf("slot %v off the grid", slot)
			}
			if !SlotAtOrBefore(slot, iv, j).Equal(slot) {
				t.Fatal("slot is not a fixed point")
			}
		}
	}
}

func TestFirstRunCatchesUpOnlyRecentSlots(t *testing.T) {
	m := Monitor{ID: "m1", IntervalS: 60}
	iv := time.Minute
	slot := SlotAtOrBefore(time.Now(), iv, Jitter(m.ID, iv))
	if got := FirstRun(slot.Add(3*time.Second), m, 25*time.Second); !got.Equal(slot) {
		t.Fatalf("recent slot: got %v want %v", got, slot)
	}
	if got := FirstRun(slot.Add(30*time.Second), m, 25*time.Second); !got.Equal(slot.Add(iv)) {
		t.Fatalf("old slot: got %v want %v", got, slot.Add(iv))
	}
}

func TestQuorumDefaultsToMajority(t *testing.T) {
	for n, want := range map[int]int32{1: 1, 2: 2, 3: 2, 4: 3} {
		if got := Quorum(Monitor{Regions: make([]string, n)}); got != want {
			t.Errorf("%d regions: got %d want %d", n, got, want)
		}
	}
	q := int16(3)
	if got := Quorum(Monitor{Regions: make([]string, 4), Quorum: &q}); got != 3 {
		t.Errorf("explicit: got %d", got)
	}
}

func ptr[T any](v T) *T { return &v }

func TestBuildSpec(t *testing.T) {
	var key [32]byte
	_, _ = rand.Read(key[:])
	ring, err := secrets.ParseKeyRing("1:" + base64.StdEncoding.EncodeToString(key[:]))
	if err != nil {
		t.Fatal(err)
	}
	id, enc, err := ring.Encrypt([]byte(`{"Authorization":"Bearer x"}`), secrets.AADMonitorHeaders)
	if err != nil {
		t.Fatal(err)
	}
	m := Monitor{
		ID: "m1", Type: "KEYWORD", Target: "https://example.com", Method: "POST",
		HeadersEnc: enc, EncKeyID: &id, Body: ptr(`{"a":1}`),
		ExpectStatus: [][2]int32{{200, 299}, {301, 302}},
		Keyword:      ptr("error"), KeywordMode: ptr("NOT_CONTAINS"),
		FollowRedirects: true, MaxLatencyMs: ptr(int32(1500)), TimeoutMs: 7000, IntervalS: 60,
	}
	spec, err := BuildSpec(m, ring)
	if err != nil {
		t.Fatal(err)
	}
	if spec.GetType() != kapb.CheckSpec_TYPE_HTTP || spec.GetKeyword() != "error" || !spec.GetKeywordMustBeAbsent() {
		t.Fatalf("keyword: %v", spec)
	}
	if len(spec.GetExpectStatus()) != 2 || spec.GetExpectStatus()[1].GetFrom() != 301 || spec.GetExpectStatus()[1].GetTo() != 302 {
		t.Fatalf("expect: %v", spec.GetExpectStatus())
	}
	if spec.GetHeaders()["Authorization"] != "Bearer x" || string(spec.GetBody()) != `{"a":1}` {
		t.Fatalf("headers/body: %v", spec)
	}
	if spec.GetMaxLatencyMs() != 1500 || spec.GetTimeoutMs() != 7000 || !spec.GetFollowRedirects() || spec.GetMethod() != "POST" {
		t.Fatalf("fields: %v", spec)
	}
	m.KeywordMode = ptr("CONTAINS")
	if spec, _ = BuildSpec(m, ring); spec.GetKeywordMustBeAbsent() {
		t.Fatal("CONTAINS must not be absent")
	}
	m.EncKeyID = ptr(int16(9))
	if _, err := BuildSpec(m, ring); err == nil {
		t.Fatal("unknown key must fail")
	}
}

// The row carries HTTP values, some of them column defaults; none may reach the probe.
func testBuildSpecPort(t *testing.T, typ, target string, want kapb.CheckSpec_Type) {
	t.Helper()
	m := Monitor{
		ID: "m1", Type: typ, Target: target, Method: "GET", HeadersEnc: []byte("x"), Body: ptr("b"),
		ExpectStatus: [][2]int32{{200, 399}}, Keyword: ptr("k"), KeywordMode: ptr("NOT_CONTAINS"),
		FollowRedirects: true, MaxLatencyMs: ptr(int32(500)), TimeoutMs: 7000, IntervalS: 60,
	}
	spec, err := BuildSpec(m, nil)
	if err != nil {
		t.Fatal(err)
	}
	if w := (&kapb.CheckSpec{Type: want, Target: target, TimeoutMs: 7000}); !proto.Equal(spec, w) {
		t.Fatalf("spec %v, want %v", spec, w)
	}
}

func TestBuildSpecTCP(t *testing.T) {
	testBuildSpecPort(t, "TCP", "db.example.com:5432", kapb.CheckSpec_TYPE_TCP)
}

func TestBuildSpecTLS(t *testing.T) {
	testBuildSpecPort(t, "TLS", "mail.example.com:993", kapb.CheckSpec_TYPE_TLS)
}

func TestBuildSpecRefusesOtherTypes(t *testing.T) {
	for _, typ := range []string{"HEARTBEAT", ""} {
		if spec, err := BuildSpec(Monitor{ID: "m1", Type: typ}, nil); err == nil {
			t.Errorf("type %q gave %v", typ, spec)
		}
	}
}
