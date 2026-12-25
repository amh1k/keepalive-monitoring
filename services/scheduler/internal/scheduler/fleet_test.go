package scheduler

import (
	"context"
	"errors"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/amh1k/keepalive-monitoring/pkg/kapb"
)

// fakeFleetStore records writes; failUpserts makes that many upserts fail first; block makes every
// call wait for its context.
type fakeFleetStore struct {
	mu          sync.Mutex
	upserts     [][]ProbeRow
	events      []SystemEvent
	failUpserts int
	block       bool
}

func (s *fakeFleetStore) UpsertProbes(ctx context.Context, rows []ProbeRow) error {
	if s.block {
		<-ctx.Done()
		return ctx.Err()
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.failUpserts > 0 {
		s.failUpserts--
		return errors.New("db down")
	}
	s.upserts = append(s.upserts, append([]ProbeRow(nil), rows...))
	return nil
}

func (s *fakeFleetStore) InsertSystemEvents(ctx context.Context, evs []SystemEvent) error {
	if s.block {
		<-ctx.Done()
		return ctx.Err()
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.events = append(s.events, evs...)
	return nil
}

var fleetT0 = time.Date(2026, 12, 15, 10, 0, 0, 0, time.UTC)

func okReport(i int, health kapb.ProbeHealth, cold bool) CallReport {
	return CallReport{Region: "fra", ProbeID: "aws:eu-central-1", Version: "v1.2.3", Outcome: OutcomeOK,
		Health: health, ColdStart: cold, At: fleetT0.Add(time.Duration(i) * time.Second)}
}

func TestFleetUpsertsOncePerFlush(t *testing.T) {
	st := &fakeFleetStore{}
	f := NewFleet(st, nil)
	for i := range 10 {
		h := kapb.ProbeHealth_PROBE_HEALTH_HEALTHY
		if i == 9 {
			h = kapb.ProbeHealth_PROBE_HEALTH_UNHEALTHY
		}
		f.Record(okReport(i, h, i == 3))
	}
	f.flush(context.Background())
	if len(st.upserts) != 1 || len(st.upserts[0]) != 1 {
		t.Fatalf("upserts %+v", st.upserts)
	}
	r := st.upserts[0][0]
	if r.ID != "aws:eu-central-1" || r.Region != "fra" || r.Version != "v1.2.3" || r.Healthy ||
		!r.LastBatchAt.Equal(fleetT0.Add(9*time.Second)) || r.LastColdStartAt == nil || !r.LastColdStartAt.Equal(fleetT0.Add(3*time.Second)) {
		t.Fatalf("row %+v", r)
	}

	// Without a cold start in the window, LastColdStartAt stays unset (the store keeps the old one).
	f.Record(okReport(20, kapb.ProbeHealth_PROBE_HEALTH_HEALTHY, false))
	f.flush(context.Background())
	if len(st.upserts) != 2 || st.upserts[1][0].LastColdStartAt != nil {
		t.Fatalf("second upsert %+v", st.upserts[1])
	}
	// Nothing pending: no write.
	f.flush(context.Background())
	if len(st.upserts) != 2 {
		t.Fatalf("%d upserts", len(st.upserts))
	}
}

func TestFleetEventsOnlyOnTransitions(t *testing.T) {
	st := &fakeFleetStore{}
	f := NewFleet(st, nil)
	healthy, unhealthy := kapb.ProbeHealth_PROBE_HEALTH_HEALTHY, kapb.ProbeHealth_PROBE_HEALTH_UNHEALTHY
	unavailable := CallReport{Region: "fra", ProbeID: "aws:eu-central-1", Outcome: OutcomeUnavailable, Detail: "probe answered 429", At: fleetT0}
	for _, r := range []CallReport{
		okReport(0, healthy, false), okReport(1, unhealthy, false), okReport(2, unhealthy, false), okReport(3, healthy, false),
		unavailable, unavailable,
		{Region: "fra", Outcome: OutcomeSkipped, Detail: DetailConcurrency, At: fleetT0},
	} {
		f.Record(r)
	}
	f.flush(context.Background())
	var kinds []string
	for _, e := range st.events {
		kinds = append(kinds, e.Kind)
	}
	if !slices.Equal(kinds, []string{EventProbeUnhealthy, EventProbeUnavailable}) {
		t.Fatalf("events %v", kinds)
	}
	e := st.events[1]
	if e.Region != "fra" || e.Data["probe_id"] != "aws:eu-central-1" || e.Data["detail"] != "probe answered 429" {
		t.Fatalf("event %+v", e)
	}
}

func TestFleetSurvivesStoreErrors(t *testing.T) {
	st := &fakeFleetStore{failUpserts: 1}
	f := NewFleet(st, nil)
	f.Record(okReport(0, kapb.ProbeHealth_PROBE_HEALTH_HEALTHY, true))
	f.flush(context.Background())
	if len(st.upserts) != 0 {
		t.Fatal("a failed upsert was recorded")
	}
	f.Record(okReport(1, kapb.ProbeHealth_PROBE_HEALTH_HEALTHY, false))
	f.flush(context.Background())
	if len(st.upserts) != 1 {
		t.Fatalf("%d upserts after the retry", len(st.upserts))
	}
	r := st.upserts[0][0]
	if !r.LastBatchAt.Equal(fleetT0.Add(time.Second)) || r.LastColdStartAt == nil || !r.LastColdStartAt.Equal(fleetT0) {
		t.Fatalf("row after the retry %+v", r)
	}

	// A store that blocks never slows Record down.
	blocked := NewFleet(&fakeFleetStore{block: true}, nil)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { defer close(done); blocked.Run(ctx, time.Millisecond) }()
	blocked.Record(okReport(0, kapb.ProbeHealth_PROBE_HEALTH_HEALTHY, false))
	time.Sleep(20 * time.Millisecond) // a flush is now stuck in the store
	for i := range 100 {
		start := time.Now()
		blocked.Record(okReport(i, kapb.ProbeHealth_PROBE_HEALTH_UNHEALTHY, false))
		if el := time.Since(start); el >= 10*time.Millisecond {
			t.Fatalf("Record took %v", el)
		}
	}
	cancel()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("Run did not stop")
	}
}

func TestFleetHealth(t *testing.T) {
	f := NewFleet(&fakeFleetStore{}, nil)
	if _, known := f.Health("fra"); known {
		t.Fatal("health known before any report")
	}
	f.Record(CallReport{Region: "fra", Outcome: OutcomeUnavailable, At: fleetT0})
	if _, known := f.Health("fra"); known {
		t.Fatal("health known from an unavailable call")
	}
	f.Record(okReport(0, kapb.ProbeHealth_PROBE_HEALTH_UNHEALTHY, false))
	if healthy, known := f.Health("fra"); !known || healthy {
		t.Fatalf("health %v known %v", healthy, known)
	}
}
