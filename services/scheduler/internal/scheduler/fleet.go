package scheduler

import (
	"context"
	"log/slog"
	"sync"
	"time"

	"github.com/amh1k/keepalive-monitoring/pkg/kapb"
)

// System event kinds the scheduler writes (D33).
const (
	EventProbeUnhealthy   = "PROBE_UNHEALTHY"
	EventProbeUnavailable = "PROBE_UNAVAILABLE"
)

// fleetFinalFlush bounds the last flush when Run's context ends.
const fleetFinalFlush = 2 * time.Second

// ProbeRow is one probes row.
type ProbeRow struct {
	ID, Region, Version string
	Healthy             bool
	LastBatchAt         time.Time
	LastColdStartAt     *time.Time
}

// SystemEvent is one system_events row.
type SystemEvent struct {
	Kind, Region string // Kind "PROBE_UNHEALTHY" | "PROBE_UNAVAILABLE"
	At           time.Time
	Data         map[string]any // probe_id, detail
}

// FleetStore writes the fleet's rows.
type FleetStore interface {
	UpsertProbes(ctx context.Context, rows []ProbeRow) error
	InsertSystemEvents(ctx context.Context, evs []SystemEvent) error
}

type regionState int

const (
	stateHealthy regionState = iota
	stateUnhealthy
	stateUnavailable
)

// Fleet turns call reports into probes rows, coalesced per probe_id, and system_events rows, one
// per region state change (D33). It is safe for concurrent use.
type Fleet struct {
	store FleetStore
	log   *slog.Logger

	mu      sync.Mutex
	rows    map[string]ProbeRow // pending upserts by probe id
	events  []SystemEvent       // pending inserts
	state   map[string]regionState
	healthy map[string]bool // region → health of its last OK batch
}

// NewFleet returns a fleet writing to store.
func NewFleet(store FleetStore, log *slog.Logger) *Fleet {
	if log == nil {
		log = slog.New(slog.DiscardHandler)
	}
	return &Fleet{store: store, log: log, rows: map[string]ProbeRow{}, state: map[string]regionState{}, healthy: map[string]bool{}}
}

// Record notes one call. It never blocks on the store and ignores skipped calls, which were never
// sent.
func (f *Fleet) Record(r CallReport) {
	if r.Outcome == OutcomeSkipped {
		return
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	next, detail := stateUnavailable, r.Detail
	if r.Outcome == OutcomeOK {
		next, detail = stateHealthy, ""
		if r.Health == kapb.ProbeHealth_PROBE_HEALTH_UNHEALTHY {
			next, detail = stateUnhealthy, "probe canaries failing"
		}
		f.healthy[r.Region] = next == stateHealthy
		if r.ProbeID != "" {
			f.mergeRow(ProbeRow{ID: r.ProbeID, Region: r.Region, Version: r.Version, Healthy: next == stateHealthy,
				LastBatchAt: r.At, LastColdStartAt: coldStartAt(r)})
		}
	}
	// A region nothing is known about counts as healthy, so a first bad call is a transition.
	if prev := f.state[r.Region]; prev != next {
		f.state[r.Region] = next
		kind := ""
		switch next {
		case stateUnhealthy:
			kind = EventProbeUnhealthy
		case stateUnavailable:
			kind = EventProbeUnavailable
		}
		if kind != "" {
			data := map[string]any{"detail": detail}
			if r.ProbeID != "" {
				data["probe_id"] = r.ProbeID
			}
			f.events = append(f.events, SystemEvent{Kind: kind, Region: r.Region, At: r.At, Data: data})
		}
	}
}

func coldStartAt(r CallReport) *time.Time {
	if !r.ColdStart {
		return nil
	}
	at := r.At
	return &at
}

// mergeRow folds row into the pending upsert of its probe; the newest batch wins, and a cold start
// is kept until a newer one replaces it. Callers hold f.mu.
func (f *Fleet) mergeRow(row ProbeRow) {
	old, ok := f.rows[row.ID]
	if ok && old.LastBatchAt.After(row.LastBatchAt) {
		row, old = old, row
	}
	if ok && row.LastColdStartAt == nil {
		row.LastColdStartAt = old.LastColdStartAt
	} else if ok && old.LastColdStartAt != nil && old.LastColdStartAt.After(*row.LastColdStartAt) {
		row.LastColdStartAt = old.LastColdStartAt
	}
	f.rows[row.ID] = row
}

// Health is the region's health from its last OK batch; known is false before any.
func (f *Fleet) Health(region string) (healthy, known bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	healthy, known = f.healthy[region]
	return healthy, known
}

// Run flushes every interval, and once more (within 2 s) when ctx ends.
func (f *Fleet) Run(ctx context.Context, every time.Duration) {
	t := time.NewTicker(every)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			fctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), fleetFinalFlush)
			f.flush(fctx)
			cancel()
			return
		case <-t.C:
			f.flush(ctx)
		}
	}
}

// flush writes the pending rows. What fails stays pending for the next flush.
func (f *Fleet) flush(ctx context.Context) {
	f.mu.Lock()
	rows := make([]ProbeRow, 0, len(f.rows))
	for _, r := range f.rows {
		rows = append(rows, r)
	}
	evs := f.events
	f.rows, f.events = map[string]ProbeRow{}, nil
	f.mu.Unlock()

	if len(rows) > 0 {
		if err := f.store.UpsertProbes(ctx, rows); err != nil {
			f.log.Warn("writing probes failed; retrying on the next flush", "rows", len(rows), "err", err)
			f.mu.Lock()
			for _, r := range rows {
				f.mergeRow(r)
			}
			f.mu.Unlock()
		}
	}
	if len(evs) > 0 {
		if err := f.store.InsertSystemEvents(ctx, evs); err != nil {
			f.log.Warn("writing system events failed; retrying on the next flush", "events", len(evs), "err", err)
			f.mu.Lock()
			f.events = append(evs, f.events...)
			f.mu.Unlock()
		}
	}
}
