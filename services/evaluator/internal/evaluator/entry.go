// Package evaluator turns the ka:results stream into round verdicts, monitor state and incidents
// (docs/PRODUCT_SPEC.md sections 6.6 and 8.1).
package evaluator

import (
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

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

// heartbeatRegion is the one region of a cron job's rounds. It is not a city.
const heartbeatRegion = "hb"

// votes reports whether an entry of this source is a vote in its round. PROBE_UNAVAILABLE only
// settles its region: the check never ran, or a missed ping may be our own outage's fault.
func votes(source kapb.ResultEntry_Source) bool {
	switch source {
	case kapb.ResultEntry_SOURCE_PROBE, kapb.ResultEntry_SOURCE_HEARTBEAT_PING, kapb.ResultEntry_SOURCE_HEARTBEAT_MISSED:
		return true
	}
	return false
}

const maxUnjudged = 40 * 24 * time.Hour

// unjudgedDeadline returns the deadline of a missed run that the scheduler reports at a second look,
// scheduledMs, because it couldn't judge the run in time (stream.proto). 0 for every other entry.
func unjudgedDeadline(source kapb.ResultEntry_Source, startedMs, scheduledMs int64) int64 {
	if source != kapb.ResultEntry_SOURCE_HEARTBEAT_MISSED || startedMs <= 0 || startedMs >= scheduledMs ||
		scheduledMs-startedMs > maxUnjudged.Milliseconds() {
		return 0
	}
	return startedMs
}

// The database's result_source has the names of the protobuf enum without this prefix.
const sourcePrefix = "SOURCE_"

func sourceName(s kapb.ResultEntry_Source) string {
	return strings.TrimPrefix(s.String(), sourcePrefix)
}

func sourceFromName(name string) kapb.ResultEntry_Source {
	return kapb.ResultEntry_Source(kapb.ResultEntry_Source_value[sourcePrefix+name])
}

// FromStream validates an entry.
//   - PROBE, PROBE_UNAVAILABLE and HEARTBEAT_* need a result with monitor_id, region and scheduled_at_ms; 1–8
//     expected_regions that include the region; 1 ≤ quorum ≤ len(expected_regions); deadline_ms > 0.
//   - HEARTBEAT_* only come from region "hb", and PROBE never does. "hb" is always the only
//     expected region.
//   - WATERMARK needs watermark_ms > 0.
//   - Anything else is an error.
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
	case kapb.ResultEntry_SOURCE_PROBE, kapb.ResultEntry_SOURCE_PROBE_UNAVAILABLE,
		kapb.ResultEntry_SOURCE_HEARTBEAT_PING, kapb.ResultEntry_SOURCE_HEARTBEAT_MISSED:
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
	if slices.Contains(regions, heartbeatRegion) && len(regions) > 1 {
		return Entry{}, fmt.Errorf("region %q among others", heartbeatRegion)
	}
	hb := r.GetRegion() == heartbeatRegion
	switch src := e.GetSource(); src {
	case kapb.ResultEntry_SOURCE_PROBE:
		if hb {
			return Entry{}, fmt.Errorf("%s from region %q", src, r.GetRegion())
		}
	case kapb.ResultEntry_SOURCE_HEARTBEAT_PING, kapb.ResultEntry_SOURCE_HEARTBEAT_MISSED:
		if !hb {
			return Entry{}, fmt.Errorf("%s from region %q", src, r.GetRegion())
		}
		if src == kapb.ResultEntry_SOURCE_HEARTBEAT_MISSED && r.GetOk() {
			return Entry{}, errors.New("a missed run that is ok")
		}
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
