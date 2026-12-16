package evaluator

import (
	"reflect"
	"testing"
	"time"
)

var cfg = MonitorConfig{UserID: "u", FailureThreshold: 2, RecoveryThreshold: 2}

func i32(v int32) *int32 { return &v }

// decided builds a decided round with the given verdict at scheduled time sched (seconds).
func decided(sched int64, v Verdict) *Round {
	r := &Round{Key: RoundKey{"m", sched * 1000}, ExpectedRegions: regions3, Quorum: 2, Settled: map[string]Vote{}, Verdict: v, Reason: "ALL_REPORTED"}
	ok := map[Verdict][]bool{Up: {true, true, true}, Degraded: {true, true, false}, Down: {false, false, true}}[v]
	for i, o := range ok {
		r.Settled[regions3[i]] = Vote{Region: regions3[i], OK: o, Eligible: true, TotalMs: i32(int32(100 + i)), ErrorClass: map[bool]string{false: "TIMEOUT"}[o]}
	}
	return r
}

func fold(t *testing.T, s MonitorState, rs ...*Round) (MonitorState, []Effect) {
	t.Helper()
	var effs []Effect
	for _, r := range rs {
		var e Effect
		var ok bool
		s, e, ok = Apply(s, cfg, r)
		if !ok {
			t.Fatalf("round %d not applied", r.Key.ScheduledAtMs)
		}
		effs = append(effs, e)
	}
	return s, effs
}

func TestOpensAtTheFailureThresholdOnce(t *testing.T) {
	s, effs := fold(t, MonitorState{}, decided(1, Up), decided(2, Down), decided(3, Down), decided(4, Down))
	if effs[2].Open == nil || effs[1].Open != nil || effs[3].Open != nil {
		t.Fatalf("effects %+v", effs)
	}
	o := effs[2].Open
	if !o.FirstFailureAt.Equal(time.UnixMilli(2000)) || o.ErrorClass != "TIMEOUT" || !reflect.DeepEqual(o.FailingRegions, []string{"fra", "iad"}) {
		t.Fatalf("open %+v", o)
	}
	if !s.OpenIncident || s.ConsecutiveDown != 3 || s.ConsecutiveUp != 0 || s.Verdict != Down {
		t.Fatalf("state %+v", s)
	}
}

func TestOpenPicksTheMostCommonErrorClass(t *testing.T) {
	r := decided(1, Down)
	r.Settled["fra"] = Vote{Region: "fra", Eligible: true, ErrorClass: "DNS_FAILURE"}
	r.Settled["iad"] = Vote{Region: "iad", Eligible: true, ErrorClass: "CONNECTION_REFUSED"}
	r.Settled["sin"] = Vote{Region: "sin", Eligible: false, ErrorClass: "AAA"}
	_, eff, _ := Apply(MonitorState{ConsecutiveDown: 1, Verdict: Down}, cfg, r)
	if eff.Open == nil || eff.Open.ErrorClass != "CONNECTION_REFUSED" || len(eff.Open.FailingRegions) != 2 {
		t.Fatalf("open %+v", eff.Open)
	}
}

func TestResolvesAtTheRecoveryThreshold(t *testing.T) {
	s, effs := fold(t, MonitorState{}, decided(1, Down), decided(2, Down), decided(3, Up), decided(4, Up), decided(5, Up))
	if effs[2].Resolve || !effs[3].Resolve || effs[4].Resolve {
		t.Fatalf("effects %+v", effs)
	}
	if s.OpenIncident || s.ConsecutiveUp != 3 {
		t.Fatalf("state %+v", s)
	}
}

func TestUnknownHoldsEverything(t *testing.T) {
	s, _ := fold(t, MonitorState{}, decided(1, Down))
	n, effs := fold(t, s, decided(2, Unknown), decided(3, Unknown))
	if n.Verdict != Down || n.ConsecutiveDown != 1 || n.ConsecutiveUp != 0 || !n.VerdictSince.Equal(s.VerdictSince) || n.OpenIncident {
		t.Fatalf("state %+v", n)
	}
	if effs[0] != (Effect{}) || effs[1] != (Effect{}) {
		t.Fatalf("effects %+v", effs)
	}
	if !n.LastRoundAt.Equal(time.UnixMilli(3000)) {
		t.Fatal("LastRoundAt not moved")
	}
}

func TestDegradedCountsTowardRecovery(t *testing.T) {
	s, effs := fold(t, MonitorState{}, decided(1, Down), decided(2, Down), decided(3, Degraded), decided(4, Down), decided(5, Degraded), decided(6, Degraded))
	if s.ConsecutiveDown != 0 || s.ConsecutiveUp != 2 || !effs[5].Resolve || s.Verdict != Degraded {
		t.Fatalf("state %+v effects %+v", s, effs)
	}
	if effs[3].Open != nil {
		t.Fatal("DEGRADED did not reset consecutive_down")
	}
}

func TestStaleRoundIsIgnored(t *testing.T) {
	s, _ := fold(t, MonitorState{}, decided(5, Up))
	for _, sched := range []int64{5, 4} {
		n, eff, ok := Apply(s, cfg, decided(sched, Down))
		if ok || !reflect.DeepEqual(n, s) || eff != (Effect{}) {
			t.Fatalf("stale round %d applied", sched)
		}
	}
}

func TestSlowFailedRoundCannotReopenAfterRecovery(t *testing.T) {
	s, _ := fold(t, MonitorState{}, decided(1, Down), decided(2, Down), decided(4, Up), decided(5, Up))
	if s.OpenIncident {
		t.Fatal("not resolved")
	}
	n, eff, ok := Apply(s, cfg, decided(3, Down))
	if ok || eff.Open != nil || n.OpenIncident {
		t.Fatal("slow DOWN round reopened the incident")
	}
}

func TestVerdictSinceChangesOnlyWithTheVerdict(t *testing.T) {
	s, _ := fold(t, MonitorState{}, decided(1, Up), decided(2, Up))
	if !s.VerdictSince.Equal(time.UnixMilli(1000)) {
		t.Fatalf("since %v", s.VerdictSince)
	}
	s, _ = fold(t, s, decided(3, Degraded), decided(4, Unknown), decided(5, Degraded))
	if !s.VerdictSince.Equal(time.UnixMilli(3000)) {
		t.Fatalf("since %v", s.VerdictSince)
	}
}

func TestRegionChips(t *testing.T) {
	s := MonitorState{Regions: map[string]RegionChip{"fra": {OK: false}, "iad": {OK: false}, "old": {OK: true}}}
	r := decided(1, Up)
	r.ExpectedRegions = []string{"fra", "iad"}
	delete(r.Settled, "sin")
	r.Settled["iad"] = Vote{Region: "iad", OK: true, Eligible: false}
	n, _, _ := Apply(s, cfg, r)
	want := map[string]RegionChip{"fra": {OK: true, Ms: i32(100)}, "iad": {OK: false}}
	if !reflect.DeepEqual(n.Regions, want) {
		t.Fatalf("chips %+v", n.Regions)
	}
	if _, ok := s.Regions["fra"]; !ok || s.Regions["fra"].OK {
		t.Fatal("input state mutated")
	}
}
