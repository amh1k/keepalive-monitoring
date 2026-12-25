package evaluator

import (
	"fmt"
	"math/rand"
	"reflect"
	"testing"

	"github.com/amh1k/keepalive-monitoring/pkg/kapb"
)

var regions3 = []string{"fra", "iad", "sin"}

func vote(mon string, sched int64, region string, ok bool, received int64) Entry {
	return Entry{
		Source:          kapb.ResultEntry_SOURCE_PROBE,
		Result:          &kapb.CheckResult{MonitorId: mon, Region: region, ScheduledAtMs: sched, Ok: ok},
		ExpectedRegions: regions3,
		Quorum:          2,
		DispatchedAtMs:  sched + 1000,
		DeadlineMs:      sched + 41000,
		ReceivedAtMs:    received,
	}
}

func mark(t int64) Entry {
	return Entry{Source: kapb.ResultEntry_SOURCE_WATERMARK, WatermarkMs: t}
}

func TestClosesWhenEveryRegionHasSettled(t *testing.T) {
	a := NewAssembler()
	k := RoundKey{"m", 1000}
	for i, r := range regions3 {
		ad := a.Add(vote("m", 1000, r, true, 2000))
		if ad.New != (i == 0) {
			t.Fatalf("New = %v for vote %d", ad.New, i)
		}
		if got := a.TakeReady(); i < 2 && len(got) != 0 {
			t.Fatalf("round decided after %d votes", i+1)
		}
		if i < 2 && !a.Open(k) {
			t.Fatal("round not open")
		}
	}
	// the third Add's TakeReady already took it above; redo to check the round contents
	a = NewAssembler()
	for _, r := range regions3 {
		a.Add(vote("m", 1000, r, true, 2000))
	}
	got := a.TakeReady()
	if len(got) != 1 || got[0].Verdict != Up || got[0].Reason != "ALL_REPORTED" || got[0].Reporting != 3 {
		t.Fatalf("got %+v", got)
	}
	if a.Open(k) {
		t.Fatal("taken round still open")
	}
}

func TestUnavailableRegionSettlesWithoutAVote(t *testing.T) {
	a := NewAssembler()
	a.Add(vote("m", 1000, "fra", true, 2000))
	a.Add(vote("m", 1000, "iad", false, 2000))
	u := vote("m", 1000, "sin", false, 2000)
	u.Source = kapb.ResultEntry_SOURCE_PROBE_UNAVAILABLE
	a.Add(u)
	got := a.TakeReady()
	if len(got) != 1 || got[0].Reason != "ALL_REPORTED" || got[0].Reporting != 2 || got[0].Verdict != Degraded {
		t.Fatalf("got %+v", got)
	}
	if got[0].Settled["sin"].Eligible {
		t.Fatal("unavailable region voted")
	}
}

func TestLateVoteIsKeptButNotCounted(t *testing.T) {
	a := NewAssembler()
	a.Add(vote("m", 1000, "fra", true, 2000))
	a.Add(vote("m", 1000, "iad", true, 2000))
	ad := a.Add(vote("m", 1000, "sin", false, 42001))
	if !ad.Late || ad.Round.Settled["sin"].Eligible {
		t.Fatalf("late vote: %+v", ad)
	}
	got := a.TakeReady()
	if len(got) != 1 || got[0].Verdict != Up || got[0].Reporting != 2 {
		t.Fatalf("got %+v", got)
	}
	if ad := (NewAssembler()).Add(vote("m", 1000, "fra", true, 42000)); ad.Late {
		t.Fatal("received at the deadline is on time")
	}
}

func TestUnhealthyProbeVoteIsNotCounted(t *testing.T) {
	a := NewAssembler()
	a.Add(vote("m", 1000, "fra", true, 2000))
	a.Add(vote("m", 1000, "iad", true, 2000))
	e := vote("m", 1000, "sin", false, 2000)
	e.Unhealthy = true
	ad := a.Add(e)
	if ad.Late || ad.Round.Settled["sin"].Eligible {
		t.Fatalf("unhealthy vote: %+v", ad)
	}
	if got := a.TakeReady(); len(got) != 1 || got[0].Verdict != Up || got[0].Reporting != 2 {
		t.Fatalf("got %+v", got)
	}
}

func TestFirstEntryPerRegionWins(t *testing.T) {
	a := NewAssembler()
	a.Add(vote("m", 1000, "fra", true, 2000))
	ad := a.Add(vote("m", 1000, "fra", false, 2000))
	if ad.New || !ad.Round.Settled["fra"].OK {
		t.Fatalf("second entry changed the round: %+v", ad.Round.Settled)
	}
}

func TestMetadataComesFromTheFirstEntry(t *testing.T) {
	a := NewAssembler()
	a.Add(vote("m", 1000, "fra", true, 2000))
	e := vote("m", 1000, "iad", true, 2000)
	e.ExpectedRegions = []string{"iad"}
	e.Quorum = 1
	e.DeadlineMs = 99
	e.DispatchedAtMs = 7
	r := a.Add(e).Round
	if !reflect.DeepEqual(r.ExpectedRegions, regions3) || r.Quorum != 2 || r.DeadlineMs != 42000 || r.DispatchedAtMs != 2000 {
		t.Fatalf("metadata changed: %+v", r)
	}
	if len(a.TakeReady()) != 0 {
		t.Fatal("decided early")
	}
}

func TestWatermarkClosesOnlyAfterTheDeadline(t *testing.T) {
	a := NewAssembler()
	a.Add(vote("m", 1000, "fra", false, 2000))
	a.Add(vote("m", 1000, "iad", false, 2000))
	a.Advance(42000)
	if a.Watermark() != 42000 || len(a.TakeReady()) != 0 {
		t.Fatal("closed at the deadline")
	}
	a.Advance(42001)
	got := a.TakeReady()
	if len(got) != 1 || got[0].Reason != "DEADLINE" || got[0].Verdict != Down || got[0].Reporting != 2 {
		t.Fatalf("got %+v", got)
	}
}

func TestLaterRoundWaitsForAnEarlierOpenRound(t *testing.T) {
	a := NewAssembler()
	a.Add(vote("m", 1000, "fra", true, 2000))
	for _, r := range regions3 {
		a.Add(vote("m", 2000, r, true, 3000))
	}
	if got := a.TakeReady(); len(got) != 0 {
		t.Fatalf("round 2 not held: %+v", got)
	}
	a.Add(vote("m", 1000, "iad", true, 2000))
	a.Add(vote("m", 1000, "sin", true, 2000))
	got := a.TakeReady()
	if len(got) != 2 || got[0].Key.ScheduledAtMs != 1000 || got[1].Key.ScheduledAtMs != 2000 {
		t.Fatalf("got %+v", got)
	}
}

func TestRestoreReopensARound(t *testing.T) {
	a := NewAssembler()
	a.Restore(&Round{Key: RoundKey{"m", 1000}, ExpectedRegions: regions3, Quorum: 2, DispatchedAtMs: 2000, DeadlineMs: 42000,
		Settled: map[string]Vote{"fra": {Region: "fra", OK: true, Eligible: true}}})
	if !a.Open(RoundKey{"m", 1000}) {
		t.Fatal("restored round not open")
	}
	if ad := a.Add(vote("m", 1000, "iad", true, 2000)); ad.New {
		t.Fatal("restored round treated as new")
	}
	a.Add(vote("m", 1000, "sin", true, 2000))
	if got := a.TakeReady(); len(got) != 1 || got[0].Reporting != 3 {
		t.Fatalf("got %+v", got)
	}
}

// backlog builds a fixed stream: 5 monitors, rounds every 20 s, some votes late or missing,
// markers every 5 s.
func backlog() []Entry {
	rng := rand.New(rand.NewSource(7))
	type item struct {
		at int64
		e  Entry
	}
	var items []item
	for i := 0; len(items) < 200; i++ {
		mon := fmt.Sprintf("m%d", i%5)
		sched := int64(1000 + (i/5)*20000)
		for _, r := range regions3 {
			switch rng.Intn(6) {
			case 0: // missing
				continue
			case 1: // late
				e := vote(mon, sched, r, rng.Intn(2) == 0, sched+41000+int64(rng.Intn(5000))+1)
				items = append(items, item{e.ReceivedAtMs, e})
			default:
				e := vote(mon, sched, r, rng.Intn(4) != 0, sched+1000+int64(rng.Intn(30000)))
				items = append(items, item{e.ReceivedAtMs, e})
			}
		}
	}
	// order by arrival and insert a marker every 5 s (a marker covers everything received before it)
	for i := 1; i < len(items); i++ {
		for j := i; j > 0 && items[j].at < items[j-1].at; j-- {
			items[j], items[j-1] = items[j-1], items[j]
		}
	}
	var out []Entry
	next := int64(5000)
	for _, it := range items {
		for it.at >= next {
			out = append(out, mark(next))
			next += 5000
		}
		out = append(out, it.e)
	}
	for k := 0; k < 12; k++ {
		out = append(out, mark(next))
		next += 5000
	}
	return out
}

func TestBacklogGivesTheSameVerdictsAsLiveProcessing(t *testing.T) {
	entries := backlog()
	feed := func(a *Assembler, e Entry) {
		if e.Source == kapb.ResultEntry_SOURCE_WATERMARK {
			a.Advance(e.WatermarkMs)
		} else {
			a.Add(e)
		}
	}
	all := NewAssembler()
	for _, e := range entries {
		feed(all, e)
	}
	batch := all.TakeReady()

	// Live processing skips entries for rounds it has already closed, as the service does (D7).
	live := NewAssembler()
	var got []*Round
	closed := map[RoundKey]bool{}
	for _, e := range entries {
		if e.Result != nil && closed[RoundKey{e.Result.MonitorId, e.Result.ScheduledAtMs}] {
			continue
		}
		feed(live, e)
		if e.Source == kapb.ResultEntry_SOURCE_WATERMARK {
			for _, r := range live.TakeReady() {
				closed[r.Key] = true
				got = append(got, r)
			}
		}
	}
	if len(batch) == 0 {
		t.Fatal("nothing decided")
	}
	key := func(rs []*Round) map[RoundKey]*Round {
		m := map[RoundKey]*Round{}
		for _, r := range rs {
			m[r.Key] = r
		}
		return m
	}
	if !reflect.DeepEqual(key(batch), key(got)) {
		t.Fatalf("backlog decided %d rounds, live %d, or verdicts differ", len(batch), len(got))
	}
	var deadline, unknown int
	for _, r := range batch {
		if r.Reason == "DEADLINE" {
			deadline++
		}
		if r.Verdict == Unknown {
			unknown++
		}
	}
	if deadline == 0 {
		t.Fatal("sequence has no DEADLINE closes")
	}
}

// A stored row for a region the round never expected (a D8 re-send after the monitor's regions
// changed) must not count after a rebuild: reporting can never exceed the expected regions.
func TestRestoreIgnoresRegionsTheRoundDidNotExpect(t *testing.T) {
	a := NewAssembler()
	r := &Round{
		Key: RoundKey{"m", 1000}, ExpectedRegions: regions3, Quorum: 2, DeadlineMs: 41000,
		Settled: map[string]Vote{
			"fra": {Region: "fra", OK: true, Eligible: true},
			"iad": {Region: "iad", OK: true, Eligible: true},
			"sin": {Region: "sin", OK: true, Eligible: true},
			"syd": {Region: "syd", OK: false, Eligible: true},
		},
	}
	a.Restore(r)
	got := a.TakeReady()
	if len(got) != 1 {
		t.Fatalf("TakeReady returned %d rounds, want 1", len(got))
	}
	if g := got[0]; g.Verdict != Up || g.Reporting != 3 || g.Failures != 0 {
		t.Fatalf("got %s reporting %d failures %d, want UP 3 0", g.Verdict, g.Reporting, g.Failures)
	}
	if _, ok := got[0].Settled["syd"]; ok {
		t.Fatal("the unexpected region is still settled")
	}
}

func TestAssemblerTracksLastReceived(t *testing.T) {
	a := NewAssembler()
	a.Add(vote("m", 0, "fra", true, 10))
	a.Add(vote("m", 0, "iad", true, 30))
	ad := a.Add(vote("m", 0, "sin", true, 20))
	if ad.Round.LastReceivedAtMs != 30 || ad.Round.Reason != ReasonAllReported {
		t.Fatalf("LastReceivedAtMs = %d, reason %q", ad.Round.LastReceivedAtMs, ad.Round.Reason)
	}
}
