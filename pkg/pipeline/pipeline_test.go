package pipeline

import (
	"regexp"
	"testing"
	"time"

	"google.golang.org/protobuf/proto"

	"github.com/amh1k/keepalive-monitoring/pkg/kapb"
)

func TestPipelineRoundTrip(t *testing.T) {
	in := &kapb.ResultEntry{
		ExpectedRegions: []string{"fra", "iad"},
		Quorum:          2,
		DeadlineMs:      1234,
		Source:          kapb.ResultEntry_SOURCE_PROBE,
		ReceivedAtMs:    999,
	}
	tp := NewTraceparent()
	if !regexp.MustCompile(`^00-[0-9a-f]{32}-[0-9a-f]{16}-01$`).MatchString(tp) {
		t.Fatalf("bad traceparent %q", tp)
	}
	if NewTraceparent() == tp {
		t.Fatal("traceparents repeat")
	}
	fields, err := Encode(in, tp)
	if err != nil {
		t.Fatal(err)
	}
	// Redis returns field values as strings.
	asRead := map[string]any{"d": string(fields["d"].([]byte)), "tp": fields["tp"]}
	for _, values := range []map[string]any{fields, asRead} {
		out, gotTP, err := Decode(values)
		if err != nil {
			t.Fatal(err)
		}
		if !proto.Equal(in, out) || gotTP != tp {
			t.Fatalf("round trip: got %v %q", out, gotTP)
		}
	}
	if _, _, err := Decode(map[string]any{"tp": tp}); err == nil {
		t.Fatal("Decode accepted an entry without d")
	}
	if LiveChannel("m1") != "ka:live:m1" {
		t.Fatal("LiveChannel")
	}
}

func TestTraceID(t *testing.T) {
	const id = "4bf92f3577b34da6a3ce929d0e0e4736"
	valid := "00-" + id + "-00f067aa0ba902b7-01"
	if got := TraceID(valid); got != id || !ValidTraceparent(valid) {
		t.Fatalf("TraceID(%q) = %q", valid, got)
	}
	if tp := NewTraceparent(); TraceID(tp) != tp[3:35] {
		t.Fatalf("NewTraceparent %q is not valid", tp)
	}
	for _, bad := range []string{
		"",
		"00-4BF92F3577B34DA6A3CE929D0E0E4736-00F067AA0BA902B7-01",
		"00-4bf92f3577b34da6-00f067aa0ba902b7-01",
		"00-00000000000000000000000000000000-00f067aa0ba902b7-01",
		"00-" + id + "-0000000000000000-01",
		"zz-" + id + "-00f067aa0ba902b7-01",
	} {
		if got := TraceID(bad); got != "" || ValidTraceparent(bad) {
			t.Errorf("TraceID(%q) = %q, want \"\"", bad, got)
		}
	}
}

func TestChaosAndFastLaneKeys(t *testing.T) {
	if got := ChaosKey("abc"); got != "ka:chaos:abc" {
		t.Fatalf("ChaosKey = %q", got)
	}
	// 23:59 on Dec 31 UTC is already January in UTC+2: the key follows UTC.
	at := time.Date(2026, 12, 31, 23, 59, 0, 0, time.UTC).In(time.FixedZone("UTC+2", 2*3600))
	if got := FastLaneKey(at); got != "ka:fastlane:202612" {
		t.Fatalf("FastLaneKey = %q", got)
	}
	if OutboxEvents != "ka:events:outbox" || MaxFollowUps != 6 || FollowUpEvery != 10*time.Second {
		t.Fatal("constants changed")
	}
}
