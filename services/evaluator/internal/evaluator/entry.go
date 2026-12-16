// Package evaluator turns the ka:results stream into round verdicts, monitor state and incidents
// (docs/PRODUCT_SPEC.md sections 6.6 and 8.1).
package evaluator

import (
	"errors"
	"fmt"
	"slices"

	"github.com/amh1k/keepalive-monitoring/pkg/kapb"
)

// Entry is a validated ka:results entry.
type Entry struct {
	ID                                                    string // stream ID
	Source                                                kapb.ResultEntry_Source
	Result                                                *kapb.CheckResult
	ExpectedRegions                                       []string
	Quorum                                                int
	DeadlineMs, DispatchedAtMs, ReceivedAtMs, WatermarkMs int64
	Unhealthy                                             bool
	Traceparent                                           string
}

const maxRegions = 8

// FromStream validates an entry.
//   - PROBE and PROBE_UNAVAILABLE need a result with monitor_id, region and scheduled_at_ms; 1–8
//     expected_regions that include the region; 1 ≤ quorum ≤ len(expected_regions); deadline_ms > 0.
//   - WATERMARK needs watermark_ms > 0.
//   - Anything else, including HEARTBEAT_* in M2, is an error.
func FromStream(id string, e *kapb.ResultEntry, tp string) (Entry, error) {
	if e == nil {
		return Entry{}, errors.New("empty entry")
	}
	out := Entry{ID: id, Source: e.GetSource(), Traceparent: tp}
	switch e.GetSource() {
	case kapb.ResultEntry_SOURCE_WATERMARK:
		if e.GetWatermarkMs() <= 0 {
			return Entry{}, errors.New("watermark without watermark_ms")
		}
		out.WatermarkMs = e.GetWatermarkMs()
		return out, nil
	case kapb.ResultEntry_SOURCE_PROBE, kapb.ResultEntry_SOURCE_PROBE_UNAVAILABLE:
	default:
		return Entry{}, fmt.Errorf("unsupported source %s", e.GetSource())
	}
	r := e.GetResult()
	switch {
	case r == nil:
		return Entry{}, errors.New("no result")
	case r.GetMonitorId() == "":
		return Entry{}, errors.New("no monitor_id")
	case r.GetRegion() == "":
		return Entry{}, errors.New("no region")
	case r.GetScheduledAtMs() <= 0:
		return Entry{}, errors.New("no scheduled_at_ms")
	}
	regions := e.GetExpectedRegions()
	if len(regions) < 1 || len(regions) > maxRegions {
		return Entry{}, fmt.Errorf("%d expected regions, want 1 to %d", len(regions), maxRegions)
	}
	if !slices.Contains(regions, r.GetRegion()) {
		return Entry{}, fmt.Errorf("region %q is not expected", r.GetRegion())
	}
	if q := int(e.GetQuorum()); q < 1 || q > len(regions) {
		return Entry{}, fmt.Errorf("quorum %d out of range", q)
	}
	if e.GetDeadlineMs() <= 0 {
		return Entry{}, errors.New("no deadline_ms")
	}
	out.Result = r
	out.ExpectedRegions = regions
	out.Quorum = int(e.GetQuorum())
	out.DeadlineMs = e.GetDeadlineMs()
	out.DispatchedAtMs = e.GetDispatchedAtMs()
	out.ReceivedAtMs = e.GetReceivedAtMs()
	out.Unhealthy = e.GetProbeHealth() == kapb.ProbeHealth_PROBE_HEALTH_UNHEALTHY
	return out, nil
}
