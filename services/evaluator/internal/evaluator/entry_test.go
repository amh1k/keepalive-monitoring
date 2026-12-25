package evaluator

import (
	"testing"

	"github.com/amh1k/keepalive-monitoring/pkg/kapb"
)

func probeEntry(mut func(*kapb.ResultEntry)) *kapb.ResultEntry {
	e := &kapb.ResultEntry{
		Source: kapb.ResultEntry_SOURCE_PROBE,
		Result: &kapb.CheckResult{
			MonitorId: "m1", Region: "fra", ScheduledAtMs: 1000, Ok: true,
		},
		ExpectedRegions: []string{"fra", "iad", "sin"},
		Quorum:          2,
		DeadlineMs:      50000,
		DispatchedAtMs:  10000,
		ReceivedAtMs:    12000,
	}
	if mut != nil {
		mut(e)
	}
	return e
}

func TestFromStreamValidates(t *testing.T) {
	cases := []struct {
		name string
		e    *kapb.ResultEntry
		ok   bool
	}{
		{"probe", probeEntry(nil), true},
		{"unavailable", probeEntry(func(e *kapb.ResultEntry) { e.Source = kapb.ResultEntry_SOURCE_PROBE_UNAVAILABLE }), true},
		{"watermark", &kapb.ResultEntry{Source: kapb.ResultEntry_SOURCE_WATERMARK, WatermarkMs: 5}, true},
		{"watermark zero", &kapb.ResultEntry{Source: kapb.ResultEntry_SOURCE_WATERMARK}, false},
		{"nil", nil, false},
		{"no result", probeEntry(func(e *kapb.ResultEntry) { e.Result = nil }), false},
		{"no monitor", probeEntry(func(e *kapb.ResultEntry) { e.Result.MonitorId = "" }), false},
		{"no region", probeEntry(func(e *kapb.ResultEntry) { e.Result.Region = "" }), false},
		{"no scheduled", probeEntry(func(e *kapb.ResultEntry) { e.Result.ScheduledAtMs = 0 }), false},
		{"no regions", probeEntry(func(e *kapb.ResultEntry) { e.ExpectedRegions = nil }), false},
		{"nine regions", probeEntry(func(e *kapb.ResultEntry) {
			e.ExpectedRegions = []string{"fra", "a", "b", "c", "d", "e", "f", "g", "h"}
		}), false},
		{"region not expected", probeEntry(func(e *kapb.ResultEntry) { e.Result.Region = "syd" }), false},
		{"quorum zero", probeEntry(func(e *kapb.ResultEntry) { e.Quorum = 0 }), false},
		{"quorum too big", probeEntry(func(e *kapb.ResultEntry) { e.Quorum = 4 }), false},
		{"no deadline", probeEntry(func(e *kapb.ResultEntry) { e.DeadlineMs = 0 }), false},
		{"unspecified", probeEntry(func(e *kapb.ResultEntry) { e.Source = kapb.ResultEntry_SOURCE_UNSPECIFIED }), false},
		{"heartbeat ping from a city", probeEntry(func(e *kapb.ResultEntry) { e.Source = kapb.ResultEntry_SOURCE_HEARTBEAT_PING }), false},
		{"heartbeat missed from a city", probeEntry(func(e *kapb.ResultEntry) { e.Source = kapb.ResultEntry_SOURCE_HEARTBEAT_MISSED }), false},
	}
	for _, c := range cases {
		got, err := FromStream("1-0", c.e, "tp")
		if (err == nil) != c.ok {
			t.Errorf("%s: err = %v, want ok %v", c.name, err, c.ok)
			continue
		}
		if c.ok && (got.ID != "1-0" || got.Traceparent != "tp" || got.Source != c.e.Source) {
			t.Errorf("%s: bad entry %+v", c.name, got)
		}
	}
	u, _ := FromStream("2-0", probeEntry(func(e *kapb.ResultEntry) {
		e.ProbeHealth = kapb.ProbeHealth_PROBE_HEALTH_UNHEALTHY
	}), "")
	if !u.Unhealthy || u.Quorum != 2 || u.DeadlineMs != 50000 || u.ReceivedAtMs != 12000 || u.DispatchedAtMs != 10000 {
		t.Errorf("fields not copied: %+v", u)
	}
}
