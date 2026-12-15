package scheduler

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"strconv"
	"sync"
	"time"

	"google.golang.org/protobuf/proto"

	"github.com/amh1k/keepalive-monitoring/pkg/kapb"
	"github.com/amh1k/keepalive-monitoring/pkg/pipeline"
	"github.com/amh1k/keepalive-monitoring/pkg/probeauth"
)

// Dispatch limits (Global Constraints, "Scheduler timings").
const (
	MaxChecksPerCall = 50
	// MaxCallBytes caps a call's encoded checks well below the probe's 1 MiB body limit, leaving
	// room for the batch envelope. One check is at most about 40 KiB (API limits), so it always fits.
	MaxCallBytes = 768 << 10
	MaxTimeout   = 30 * time.Second
	Transit      = 5 * time.Second
	Grace        = 5 * time.Second
)

// ErrorProbeUnavailable is the error_class of a PROBE_UNAVAILABLE entry.
const ErrorProbeUnavailable = "PROBE_UNAVAILABLE"

const maxResponseBytes = 16 << 20

// TickDeadline is the deadline of a tick's rounds.
func TickDeadline(dispatchedAt time.Time) time.Time {
	return dispatchedAt.Add(MaxTimeout + Transit + Grace)
}

// FastLaneDeadline is the deadline of a fast-lane round with this timeout.
func FastLaneDeadline(dispatchedAt time.Time, timeout time.Duration) time.Time {
	return dispatchedAt.Add(timeout + Transit + Grace)
}

// Probe is one region's probe endpoint.
type Probe struct {
	Region, URL string
	Secret      []byte
}

// Round is one monitor's check at one slot, sent to all its regions.
type Round struct {
	Monitor     Monitor
	ScheduledAt time.Time
	Spec        *kapb.CheckSpec
	Traceparent string
}

// Outgoing is one result entry with the traceparent of its round.
type Outgoing struct {
	Entry       *kapb.ResultEntry
	Traceparent string
}

// Sink receives results. Receive must stamp received_at_ms and queue the entries atomically (D12).
type Sink interface {
	Receive(build func(receivedAtMs int64) []Outgoing)
}

// Dispatcher sends rounds to the probes and hands the results to Sink.
type Dispatcher struct {
	Probes map[string]Probe
	Client *http.Client
	Sink   Sink
	Now    func() time.Time
	Log    *slog.Logger
	// Report is called once per call, after its entries reach the Sink; nil = ignored. It must
	// not block.
	Report func(CallReport)

	mu        sync.Mutex
	lastProbe map[string]string // region → last probe_id seen
}

type call struct {
	region string
	checks []*kapb.CheckRequest
	rounds []*Round // parallel to checks
}

// RoundID is "<monitorId>:<scheduledAtMs>".
func RoundID(monitorID string, scheduledAt time.Time) string {
	return monitorID + ":" + strconv.FormatInt(scheduledAt.UnixMilli(), 10)
}

// Dispatch sends one tick's (or one fast-lane) rounds to every region in parallel and returns when
// every call has finished or ctx is done.
func (d *Dispatcher) Dispatch(ctx context.Context, rounds []Round, dispatchedAt, deadline time.Time) {
	byRegion := map[string]*call{}
	var order []string
	for i := range rounds {
		r := &rounds[i]
		for _, region := range r.Monitor.Regions {
			c, ok := byRegion[region]
			if !ok {
				c = &call{region: region}
				byRegion[region] = c
				order = append(order, region)
			}
			c.checks = append(c.checks, &kapb.CheckRequest{
				RoundId:       RoundID(r.Monitor.ID, r.ScheduledAt),
				MonitorId:     r.Monitor.ID,
				ScheduledAtMs: r.ScheduledAt.UnixMilli(),
				Region:        region,
				Spec:          r.Spec,
			})
			c.rounds = append(c.rounds, r)
		}
	}
	var wg sync.WaitGroup
	for _, region := range order {
		c := byRegion[region]
		for _, span := range splitCalls(c.checks) {
			start, end := span[0], span[1]
			part := &call{region: region, checks: c.checks[start:end], rounds: c.rounds[start:end]}
			wg.Go(func() { d.run(ctx, part, dispatchedAt, deadline) })
		}
	}
	done := make(chan struct{})
	go func() { wg.Wait(); close(done) }()
	select {
	case <-done:
	case <-ctx.Done():
	}
}

// splitCalls cuts checks into [start, end) spans of at most MaxChecksPerCall checks and
// MaxCallBytes encoded bytes. Every span holds at least one check.
func splitCalls(checks []*kapb.CheckRequest) [][2]int {
	var spans [][2]int
	start, size := 0, 0
	for i, c := range checks {
		n := proto.Size(c)
		if i > start && (i-start == MaxChecksPerCall || size+n > MaxCallBytes) {
			spans = append(spans, [2]int{start, i})
			start, size = i, 0
		}
		size += n
	}
	if start < len(checks) {
		spans = append(spans, [2]int{start, len(checks)})
	}
	return spans
}

func (d *Dispatcher) now() time.Time {
	if d.Now != nil {
		return d.Now()
	}
	return time.Now()
}

func (d *Dispatcher) log() *slog.Logger {
	if d.Log != nil {
		return d.Log
	}
	return slog.New(slog.DiscardHandler)
}

// callTimeout is the slowest check's timeout plus Transit.
func callTimeout(checks []*kapb.CheckRequest) time.Duration {
	var slowest time.Duration
	for _, c := range checks {
		slowest = max(slowest, time.Duration(c.GetSpec().GetTimeoutMs())*time.Millisecond)
	}
	return slowest + Transit
}

func (d *Dispatcher) run(ctx context.Context, c *call, dispatchedAt, deadline time.Time) {
	rep := CallReport{Region: c.region, BatchID: newBatchID(), Checks: len(c.checks), Outcome: OutcomeUnavailable}
	start := d.now()
	probe, ok := d.Probes[c.region]
	if !ok {
		d.log().Warn("no probe for region", "region", c.region)
		rep.Detail = "no probe configured for region"
		d.unavailable(c, dispatchedAt, deadline, rep.Detail)
		d.report(c, rep, start)
		return
	}
	timeout := callTimeout(c.checks)
	res, err := d.send(ctx, probe, c, rep.BatchID, timeout)
	if err != nil && ctx.Err() == nil && !d.now().Add(timeout).After(deadline) {
		d.log().Warn("probe call failed, retrying", "region", c.region, "batch_id", rep.BatchID, "err", err)
		res, err = d.send(ctx, probe, c, rep.BatchID, timeout)
	}
	if ctx.Err() != nil {
		return // leadership ended: the next leader re-sends these slots (D8)
	}
	if err != nil {
		d.log().Warn("probe unavailable", "region", c.region, "checks", len(c.checks), "err", err)
		rep.Detail = err.Error()
		d.unavailable(c, dispatchedAt, deadline, rep.Detail)
		d.report(c, rep, start)
		return
	}
	rep.Outcome, rep.Version, rep.Health, rep.ColdStart = OutcomeOK, res.GetProbeVersion(), res.GetHealth(), res.GetProbeColdStart()
	rep.Results = res.GetResults()
	for _, r := range rep.Results {
		if r.GetProbeId() != "" {
			rep.ProbeID = r.GetProbeId()
			break
		}
	}
	d.deliver(c, res, dispatchedAt, deadline)
	d.report(c, rep, start)
}

// report logs the call and hands it to Report.
func (d *Dispatcher) report(c *call, rep CallReport, start time.Time) {
	rep.At = d.now()
	rep.Duration = rep.At.Sub(start)
	if rep.ProbeID == "" {
		d.mu.Lock()
		rep.ProbeID = d.lastProbe[c.region]
		d.mu.Unlock()
	}
	traceID := ""
	if len(c.rounds) > 0 {
		traceID = pipeline.TraceID(c.rounds[0].Traceparent)
	}
	d.log().Info("probe call", "region", rep.Region, "batch_id", rep.BatchID, "checks", rep.Checks,
		"outcome", rep.Outcome, "ms", rep.Duration.Milliseconds(), "trace_id", traceID)
	if d.Report != nil {
		d.Report(rep)
	}
}

func (d *Dispatcher) send(ctx context.Context, probe Probe, c *call, batchID string, timeout time.Duration) (*kapb.CheckBatchResult, error) {
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	sentAt := d.now().UnixMilli()
	body, err := proto.Marshal(&kapb.CheckBatch{BatchId: batchID, Region: c.region, SentAtMs: sentAt, Checks: c.checks})
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, probe.URL, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/x-protobuf")
	req.Header.Set(probeauth.HeaderTimestamp, strconv.FormatInt(sentAt, 10))
	req.Header.Set(probeauth.HeaderSignature, probeauth.Sign(probe.Secret, sentAt, body))
	if len(c.rounds) > 0 && c.rounds[0].Traceparent != "" {
		req.Header.Set("traceparent", c.rounds[0].Traceparent)
	}
	client := d.Client
	if client == nil {
		client = http.DefaultClient
	}
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(io.LimitReader(resp.Body, maxResponseBytes))
	if err != nil {
		return nil, err
	}
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("probe answered %d", resp.StatusCode)
	}
	out := &kapb.CheckBatchResult{}
	if err := proto.Unmarshal(data, out); err != nil {
		return nil, fmt.Errorf("decode probe response: %w", err)
	}
	if len(out.GetResults()) == 0 && len(c.checks) > 0 {
		return nil, errors.New("probe returned no results")
	}
	return out, nil
}

func meta(r *Round, deadline, dispatchedAt time.Time) (regions []string, quorum int32, deadlineMs, dispatchedMs int64) {
	return append([]string(nil), r.Monitor.Regions...), Quorum(r.Monitor), deadline.UnixMilli(), dispatchedAt.UnixMilli()
}

func (d *Dispatcher) deliver(c *call, res *kapb.CheckBatchResult, dispatchedAt, deadline time.Time) {
	byRound := make(map[string]int, len(c.checks))
	for i, chk := range c.checks {
		byRound[chk.GetRoundId()] = i
	}
	seen := make([]bool, len(c.checks))
	var entries []Outgoing
	for _, r := range res.GetResults() {
		i, ok := byRound[r.GetRoundId()]
		if !ok || seen[i] {
			d.log().Warn("probe returned an unknown result", "region", c.region, "round_id", r.GetRoundId())
			continue
		}
		seen[i] = true
		if r.GetProbeId() != "" {
			d.mu.Lock()
			if d.lastProbe == nil {
				d.lastProbe = map[string]string{}
			}
			d.lastProbe[c.region] = r.GetProbeId()
			d.mu.Unlock()
		}
		regions, q, dl, dp := meta(c.rounds[i], deadline, dispatchedAt)
		entries = append(entries, Outgoing{Entry: &kapb.ResultEntry{
			Result: r, ExpectedRegions: regions, Quorum: q, DeadlineMs: dl,
			Source: kapb.ResultEntry_SOURCE_PROBE, ProbeHealth: res.GetHealth(), DispatchedAtMs: dp,
		}, Traceparent: c.rounds[i].Traceparent})
	}
	var missing []int
	for i, ok := range seen {
		if !ok {
			missing = append(missing, i)
		}
	}
	entries = append(entries, d.unavailableEntries(c, missing, dispatchedAt, deadline, "probe returned no result for this check")...)
	d.receive(entries)
}

func (d *Dispatcher) unavailable(c *call, dispatchedAt, deadline time.Time, detail string) {
	idx := make([]int, len(c.checks))
	for i := range idx {
		idx[i] = i
	}
	d.receive(d.unavailableEntries(c, idx, dispatchedAt, deadline, detail))
}

func (d *Dispatcher) unavailableEntries(c *call, idx []int, dispatchedAt, deadline time.Time, detail string) []Outgoing {
	if len(idx) == 0 {
		return nil
	}
	d.mu.Lock()
	probeID, ok := d.lastProbe[c.region]
	d.mu.Unlock()
	if !ok {
		probeID = "unknown:" + c.region
	}
	if len(detail) > 512 {
		detail = detail[:512]
	}
	detail = string(bytes.ToValidUTF8([]byte(detail), nil))
	out := make([]Outgoing, 0, len(idx))
	for _, i := range idx {
		chk := c.checks[i]
		regions, q, dl, dp := meta(c.rounds[i], deadline, dispatchedAt)
		out = append(out, Outgoing{Traceparent: c.rounds[i].Traceparent, Entry: &kapb.ResultEntry{
			Result: &kapb.CheckResult{
				RoundId: chk.GetRoundId(), MonitorId: chk.GetMonitorId(), Region: c.region, ProbeId: probeID,
				StartedAtMs: dp, Ok: false, ErrorClass: ErrorProbeUnavailable, ErrorDetail: detail,
				ScheduledAtMs: chk.GetScheduledAtMs(),
			},
			ExpectedRegions: regions, Quorum: q, DeadlineMs: dl,
			Source: kapb.ResultEntry_SOURCE_PROBE_UNAVAILABLE, DispatchedAtMs: dp,
		}})
	}
	return out
}

func (d *Dispatcher) receive(entries []Outgoing) {
	if len(entries) == 0 || d.Sink == nil {
		return
	}
	d.Sink.Receive(func(receivedAtMs int64) []Outgoing {
		for _, e := range entries {
			e.Entry.ReceivedAtMs = receivedAtMs
		}
		return entries
	})
}

func newBatchID() string {
	var b [16]byte
	_, _ = rand.Read(b[:])
	return hex.EncodeToString(b[:])
}
