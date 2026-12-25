package kapb_test

import (
	"flag"
	"os"
	"testing"

	"google.golang.org/protobuf/proto"

	"github.com/amh1k/keepalive-monitoring/pkg/kapb"
)

// The fixtures in proto/testdata are read by these tests and by the TypeScript tests in
// apps/api/tests/unit/proto, so both languages are proven to read the same bytes the same way.
//
//   - result_entry.binpb: a stream entry written by Go. Regenerate with
//     go test ./pkg/kapb/ -run Golden -update
//   - *.json: pub/sub payloads, written by hand so they document the format.
const testdata = "../../proto/testdata/"

var update = flag.Bool("update", false, "rewrite the binary golden file")

func goldenEntry() *kapb.ResultEntry {
	return &kapb.ResultEntry{
		Result: &kapb.CheckResult{
			RoundId:       "m-1:1765454400000",
			MonitorId:     "m-1",
			Region:        "fra",
			ProbeId:       "aws:eu-central-1",
			StartedAtMs:   1765454400100,
			Ok:            true,
			StatusCode:    200,
			Timings:       &kapb.Timings{DnsMs: proto.Int32(0), ConnectMs: proto.Int32(12), TlsMs: proto.Int32(30), TtfbMs: proto.Int32(80), TotalMs: proto.Int32(95)},
			ResolvedIp:    "203.0.113.10",
			ProbeVersion:  "0.1.0",
			ScheduledAtMs: 1765454400000,
			TlsNotAfterMs: proto.Int64(1773230400000),
			TlsIssuer:     "R11",
		},
		ExpectedRegions: []string{"fra", "iad", "sin"},
		Quorum:          2,
		DeadlineMs:      1765454440000,
		Source:          kapb.ResultEntry_SOURCE_PROBE,
		ProbeHealth:     kapb.ProbeHealth_PROBE_HEALTH_HEALTHY,
		DispatchedAtMs:  1765454400000,
		ReceivedAtMs:    1765454400300,
	}
}

func TestResultEntryGolden(t *testing.T) {
	want := goldenEntry()
	if *update {
		b, err := proto.Marshal(want)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(testdata+"result_entry.binpb", b, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	b, err := os.ReadFile(testdata + "result_entry.binpb")
	if err != nil {
		t.Fatalf("%v (run with -update to create it)", err)
	}
	got := &kapb.ResultEntry{}
	if err := proto.Unmarshal(b, got); err != nil {
		t.Fatal(err)
	}
	// Compare messages, not bytes: Go doesn't promise a stable byte order.
	if !proto.Equal(got, want) {
		t.Errorf("golden file decodes to %v, want %v", got, want)
	}
}

// A newer producer may add fields this code doesn't know yet. Older readers must still decode
// the entry and keep the unknown bytes, so services can be upgraded one at a time.
func TestResultEntryToleratesUnknownFields(t *testing.T) {
	b, err := proto.Marshal(goldenEntry())
	if err != nil {
		t.Fatal(err)
	}
	b = append(b, 0xA0, 0x06, 0x01) // field 100 (a varint) = 1, unknown to this version

	got := &kapb.ResultEntry{}
	if err := proto.Unmarshal(b, got); err != nil {
		t.Fatalf("an entry with an unknown field was rejected: %v", err)
	}
	if got.GetResult().GetMonitorId() != "m-1" || len(got.ProtoReflect().GetUnknown()) == 0 {
		t.Errorf("known fields lost or unknown field dropped: %v", got)
	}
}

// A phase that was never reached stays unset after a round trip, and a measured 0 stays 0.
// The evaluator stores unset as NULL, so the waterfall doesn't draw phases that never happened.
func TestUnreachedPhasesStayUnset(t *testing.T) {
	refused := &kapb.Timings{DnsMs: proto.Int32(0), TotalMs: proto.Int32(3)} // DNS cached, connect refused
	b, err := proto.Marshal(refused)
	if err != nil {
		t.Fatal(err)
	}
	got := &kapb.Timings{}
	if err := proto.Unmarshal(b, got); err != nil {
		t.Fatal(err)
	}
	if got.DnsMs == nil || *got.DnsMs != 0 {
		t.Errorf("a measured 0 ms DNS phase was lost: %v", got.DnsMs)
	}
	if got.ConnectMs != nil || got.TlsMs != nil || got.TtfbMs != nil {
		t.Errorf("phases that never ran came back set: %v", got)
	}
}

func TestMonitorEventJSON(t *testing.T) {
	got := &kapb.MonitorEvent{}
	readJSON(t, "monitor_event.json", got)
	want := &kapb.MonitorEvent{
		MonitorId:   "m-1",
		Op:          kapb.MonitorEvent_OP_UPDATED,
		Traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
	}
	if !proto.Equal(got, want) {
		t.Errorf("got %v, want %v", got, want)
	}
}

func TestLiveUpdateJSON(t *testing.T) {
	got := &kapb.LiveUpdate{}
	readJSON(t, "live_update.json", got)
	want := &kapb.LiveUpdate{
		MonitorId:      "m-1",
		Verdict:        kapb.Verdict_VERDICT_DEGRADED,
		VerdictSinceMs: 1765454400000,
		Regions: map[string]*kapb.RegionStatus{
			"fra": {Ok: true, Ms: proto.Int32(95)},
			"iad": {Ok: true, Ms: proto.Int32(0)},
			"sin": {Ok: false},
		},
		Results: []*kapb.LiveResult{{
			Result: &kapb.CheckResult{
				RoundId:       "m-1:1765454400000",
				MonitorId:     "m-1",
				Region:        "sin",
				ProbeId:       "aws:ap-southeast-1",
				StartedAtMs:   1765454400100,
				ErrorClass:    "TCP_TIMEOUT",
				Timings:       &kapb.Timings{DnsMs: proto.Int32(0)},
				ResolvedIp:    "203.0.113.10",
				ProbeVersion:  "0.1.0",
				ScheduledAtMs: 1765454400000,
			},
			Late: true,
		}},
		Traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
	}
	if !proto.Equal(got, want) {
		t.Errorf("got %v, want %v", got, want)
	}

	// What the evaluator writes is what the API reads.
	b, err := kapb.MarshalJSON(want)
	if err != nil {
		t.Fatal(err)
	}
	again := &kapb.LiveUpdate{}
	if err := kapb.UnmarshalJSON(b, again); err != nil || !proto.Equal(again, want) {
		t.Errorf("round trip: %v, %v", again, err)
	}
}

// A field added by a newer producer must not break an older consumer.
func TestUnmarshalJSONIgnoresUnknownFields(t *testing.T) {
	got := &kapb.MonitorEvent{}
	if err := kapb.UnmarshalJSON([]byte(`{"monitorId":"m-1","op":"OP_DELETED","addedLater":{"x":1}}`), got); err != nil {
		t.Fatalf("an event with an unknown field was rejected: %v", err)
	}
	if got.GetMonitorId() != "m-1" || got.GetOp() != kapb.MonitorEvent_OP_DELETED {
		t.Errorf("known fields lost: %v", got)
	}
}

func readJSON(t *testing.T, name string, m proto.Message) {
	t.Helper()
	b, err := os.ReadFile(testdata + name)
	if err != nil {
		t.Fatal(err)
	}
	if err := kapb.UnmarshalJSON(b, m); err != nil {
		t.Fatalf("%s: %v", name, err)
	}
}
