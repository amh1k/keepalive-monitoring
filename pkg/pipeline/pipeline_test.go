package pipeline

import (
	"regexp"
	"testing"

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
