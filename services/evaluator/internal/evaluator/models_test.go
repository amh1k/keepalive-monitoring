package evaluator

import (
	"encoding/csv"
	"fmt"
	"io"
	"math"
	"math/rand/v2"
	"os"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"pgregory.net/rapid"
)

const (
	minuteMs = int64(60_000)
	simStart = int64(1_800_000_000_000) - int64(1_800_000_000_000)%86_400_000 // a UTC midnight
)

func simAt(i int) int64 { return simStart + int64(i)*minuteMs }

// noisy returns ms with log-normal noise.
func noisy(r *rand.Rand, ms, sd float64) int32 {
	return int32(math.Round(ms * math.Exp(sd*r.NormFloat64())))
}

// feedAll observes the values one minute apart, starting at check from.
func feedAll(m *RegionModel, from, warmF, warmS, cities int, ms ...int32) (slow []bool, cs []Candidate) {
	for i, v := range ms {
		s, c := m.Observe(simAt(from+i), v, warmF, warmS, cities)
		slow = append(slow, s)
		if c != nil {
			cs = append(cs, *c)
		}
	}
	return slow, cs
}

func TestScoreBeforeUpdate(t *testing.T) {
	m := &RegionModel{}
	slow, _ := feedAll(m, 1, warmFast, warmSlow, 3, slices.Repeat([]int32{120}, 30)...)
	if slices.Contains(slow, true) {
		t.Fatal("a steady check was flagged")
	}
	if slow, _ := m.Observe(simAt(31), 1200, warmFast, warmSlow, 3); !slow {
		t.Fatal("a 10 × spike after 30 steady checks wasn't flagged")
	}
	if usual := math.Exp(m.Mean); usual > 130 {
		t.Errorf("the spike moved the usual value to %.0f ms", usual)
	}

	early := &RegionModel{}
	if slow, _ := feedAll(early, 1, warmFast, warmSlow, 3, append(slices.Repeat([]int32{120}, 29), 1200)...); slow[29] {
		t.Error("flagged after 29 checks")
	}
}

func TestSteadySiteIgnoresFewMs(t *testing.T) {
	m := &RegionModel{}
	slow, cs := feedAll(m, 1, warmFast, warmSlow, 3, append(slices.Repeat([]int32{20}, 200), 26)...)
	if slices.Contains(slow, true) || len(cs) > 0 {
		t.Fatal("20 → 26 ms was flagged")
	}
}

func TestShiftFound(t *testing.T) {
	early := 0
	for seed := range uint64(50) {
		r := rand.New(rand.NewPCG(seed, 1))
		m := &RegionModel{}
		for i := range 500 {
			if _, c := m.Observe(simAt(i), noisy(r, 200, 0.08), warmFast, warmSlow, 3); c != nil {
				t.Fatalf("seed %d: candidate before the shift: %+v", seed, *c)
			}
		}
		var found *Candidate
		for i := 500; i < 520 && found == nil; i++ {
			_, found = m.Observe(simAt(i), noisy(r, 400, 0.08), warmFast, warmSlow, 3)
		}
		if found == nil {
			t.Fatalf("seed %d: 2 × not found within 20 checks", seed)
		}
		if off := (found.ChangepointMs - simAt(500)) / minuteMs; off > 5 {
			t.Errorf("seed %d: the start is %d checks late", seed, off)
		} else if off < -5 {
			early++
		}
		if found.BeforeMs < 180 || found.BeforeMs > 220 || found.AfterMs < 360 || found.AfterMs > 440 {
			t.Errorf("seed %d: %d → %d ms, want about 200 → 400", seed, found.BeforeMs, found.AfterMs)
		}
	}
	// The start is where the sum was last 0. In about 1 run of 9 the sum was already a little above 0
	// when the shift came, and then the start is more than 5 checks early.
	if early > 10 {
		t.Errorf("the start was more than 5 checks early in %d of 50 runs", early)
	}
}

// When the run began before the shift, the median of its last 10 checks mixes both levels: 200 → 600 ms
// was reported as 200 → 400, and the rest of the step was then found as a second slowdown.
func TestShiftIsReportedOnceAtItsLevel(t *testing.T) {
	for _, cities := range []int{1, 3} {
		for seed := range uint64(300) {
			r := rand.New(rand.NewPCG(seed, 1))
			m := &RegionModel{}
			var cs []Candidate
			for i := range 1000 {
				ms := 200.0
				if i >= 500 {
					ms = 600
				}
				if _, c := m.Observe(simAt(i), noisy(r, ms, 0.08), warmFast, warmSlow, cities); c != nil {
					cs = append(cs, *c)
				}
			}
			if len(cs) != 1 || cs[0].AfterMs < 520 || cs[0].AfterMs > 690 {
				t.Fatalf("%d cities, seed %d: %+v, want one, 200 → 600 ms", cities, seed, cs)
			}
		}
	}
}

// With the shorter runs, a clear shift is found after about 10 checks and the model starts over from the
// new level, so a run of 20 would never be seen.
func TestOneCityShiftNeedsRunOf20(t *testing.T) {
	for _, factor := range []float64{1.5, 2, 3, 10} {
		for seed := range uint64(20) {
			r := rand.New(rand.NewPCG(seed, 2))
			m := &RegionModel{}
			for i := range 500 {
				m.Observe(simAt(i), noisy(r, 200, 0.05), warmFast, warmSlow, 1)
			}
			var cs []Candidate
			for i := 500; i < 600; i++ {
				if _, c := m.Observe(simAt(i), noisy(r, 200*factor, 0.05), warmFast, warmSlow, 1); c != nil {
					cs = append(cs, *c)
				}
			}
			confirmed, rest := Agree(cs, time.Minute, 1)
			if len(confirmed) != 1 || confirmed[0].Run < oneCityRun || len(rest) != 0 {
				t.Fatalf("%v ×, seed %d: candidates %+v, want one with a run of at least 20", factor, seed, cs)
			}
		}
	}
	// A busy quarter of an hour isn't enough.
	m := &RegionModel{}
	ms := slices.Concat(slices.Repeat([]int32{200}, 100), slices.Repeat([]int32{600}, 12), slices.Repeat([]int32{200}, 100))
	if _, cs := feedAll(m, 0, warmFast, warmSlow, 1, ms...); len(cs) > 0 {
		t.Errorf("12 slow checks gave %+v", cs)
	}
}

func TestSpikesAreNotAShift(t *testing.T) {
	for seed := range uint64(3) {
		r := rand.New(rand.NewPCG(seed, 3))
		m := &RegionModel{}
		found, flagged, spikes := 0, 0, 0
		for i := range 43_200 {
			ms := noisy(r, 200, 0.1)
			if r.Float64() < 0.01 {
				spikes++
				ms = int32(float64(ms) * (2 + 8*r.Float64()))
			}
			slow, c := m.Observe(simAt(i), ms, warmFast, warmSlow, 3)
			if slow {
				flagged++
			}
			if c != nil {
				found++
			}
		}
		if found > 1 {
			t.Errorf("seed %d: %d candidates in 30 days", seed, found)
		}
		if flagged < spikes*8/10 || flagged > spikes*12/10 {
			t.Errorf("seed %d: %d checks flagged for %d spikes", seed, flagged, spikes)
		}
	}
}

// hourHistory stands in for latency_1h: every check, by city, day and hour.
type hourHistory map[string]map[int64][]int32

func (h hourHistory) add(region string, atMs int64, ms int32) {
	if h[region] == nil {
		h[region] = map[int64][]int32{}
	}
	hour := atMs / 3_600_000
	h[region][hour] = append(h[region][hour], ms)
}

// medians returns the medians of the same hour on the previous 7 days, for days with data.
func (h hourHistory) medians(region string, atMs int64) (out []float64) {
	for d := int64(1); d <= 7; d++ {
		if vs := h[region][atMs/3_600_000-24*d]; len(vs) > 0 {
			vs = slices.Sorted(slices.Values(vs))
			out = append(out, float64(vs[len(vs)/2]))
		}
	}
	return out
}

func TestDailySwingNeedsSameHour(t *testing.T) {
	for seed := range uint64(4) {
		r := rand.New(rand.NewPCG(seed, 4))
		models, history := Models{}, hourHistory{}
		var with, without []Candidate // waiting lists
		withRule, withoutRule := 0, 0
		for i := range 30 * 24 * 60 {
			at := simAt(i)
			// 80 % of the noise is shared, and the peak is at the same time everywhere.
			shared := r.NormFloat64()
			swing := 1 + 0.3*math.Sin(2*math.Pi*float64(i%1440)/1440)
			var found []Candidate
			for _, region := range regions3 {
				noise := 0.08 * (math.Sqrt(0.8)*shared + math.Sqrt(0.2)*r.NormFloat64())
				ms := int32(math.Round(300 * swing * math.Exp(noise)))
				m, _ := models.forTarget(region, "t")
				_, c := m.Observe(at, ms, warmFast, warmSlow, len(regions3))
				history.add(region, at, ms)
				if c != nil {
					c.Region = region
					found = append(found, *c)
				}
			}
			if len(found) == 0 {
				continue
			}
			var confirmed []Candidate
			confirmed, without = Agree(append(without, found...), time.Minute, 3)
			withoutRule += len(confirmed)
			found = slices.DeleteFunc(found, func(c Candidate) bool {
				return !SameHourOK(c.AfterMs, history.medians(c.Region, c.DetectedMs))
			})
			confirmed, with = Agree(append(with, found...), time.Minute, 3)
			withRule += len(confirmed)
		}
		if withRule != 0 {
			t.Errorf("seed %d: %d confirmed", seed, withRule)
		}
		if withoutRule == 0 {
			t.Errorf("seed %d: nothing confirmed without the same-hour rule either, so this proves nothing", seed)
		}
	}
}

func TestSameHourOK(t *testing.T) {
	for _, tc := range []struct {
		name    string
		after   int32
		medians []float64
		want    bool
	}{
		{"no days", 1000, nil, false},
		{"one day", 1000, []float64{100}, false},
		{"two days", 1000, []float64{100, 100}, true},
		{"the highest of 7 counts", 300, []float64{100, 100, 100, 290, 100, 100, 100}, false},
		{"exactly 1.2 ×", 120, []float64{100, 90}, true},
		{"exactly 1.2 ×, inexact in floating point", 66, []float64{55, 55}, true},
		{"just under", 119, []float64{100, 90}, false},
		{"values that aren't numbers are no data", 1000, []float64{100, math.NaN(), math.Inf(1)}, false},
	} {
		if got := SameHourOK(tc.after, tc.medians); got != tc.want {
			t.Errorf("%s: %v", tc.name, got)
		}
	}
}

func TestDemoShiftFound(t *testing.T) {
	for seed := range uint64(1000) {
		r := rand.New(rand.NewPCG(seed, 5))
		m := &RegionModel{}
		for i := range 5 {
			m.Observe(simAt(i), noisy(r, 120, 0.1), warmDemo, warmDemo, 3)
		}
		found := 0
		for i := 1; i <= 7 && found == 0; i++ {
			if _, c := m.Observe(simAt(4+i), noisy(r, 1620, 0.1), warmDemo, warmDemo, 3); c != nil {
				found = i
			}
		}
		if found == 0 {
			t.Fatalf("seed %d: not found within 7 checks", seed)
		}
	}
}

func TestSmallShiftIgnored(t *testing.T) {
	for _, tc := range []struct{ before, after float64 }{{200, 240}, {10, 30}} {
		r := rand.New(rand.NewPCG(1, 6))
		m := &RegionModel{}
		for i := range 5000 {
			ms := tc.before
			if i >= 500 {
				ms = tc.after
			}
			if _, c := m.Observe(simAt(i), noisy(r, ms, 0.05), warmFast, warmSlow, 3); c != nil {
				t.Errorf("%v → %v ms: %+v", tc.before, tc.after, *c)
			}
		}
	}
}

func TestFasterIsNoCandidate(t *testing.T) {
	m := &RegionModel{}
	ms := slices.Concat(slices.Repeat([]int32{800}, 200), slices.Repeat([]int32{200}, 1000))
	if _, cs := feedAll(m, 0, warmFast, warmSlow, 3, ms...); len(cs) > 0 {
		t.Errorf("getting faster gave %+v", cs)
	}
	if got := math.Exp(m.SlowMean); got > 210 {
		t.Errorf("the baseline stayed at %.0f ms", got)
	}
}

func TestAgree(t *testing.T) {
	at := func(region string, check int) Candidate {
		return Candidate{Region: region, ChangepointMs: simAt(check - 10), DetectedMs: simAt(check), Run: 10}
	}
	names := func(cs []Candidate) string {
		s := ""
		for _, c := range cs {
			s += fmt.Sprintf("%s@%d ", c.Region, (c.DetectedMs-simStart)/minuteMs)
		}
		return s
	}
	type batch struct {
		add             []Candidate
		confirmed, rest string
	}
	for _, tc := range []struct {
		name    string
		regions int
		batches []batch
	}{
		{"two of three in one batch", 3, []batch{
			{[]Candidate{at("fra", 20), at("iad", 21)}, "fra@20 iad@21 ", "fra@20 iad@21 "},
		}},
		{"a waiting one, its partner, then the third city", 3, []batch{
			{[]Candidate{at("fra", 20)}, "", "fra@20 "},
			{[]Candidate{at("iad", 35)}, "fra@20 iad@35 ", "fra@20 iad@35 "},
			{[]Candidate{at("sin", 40)}, "sin@40 ", "iad@35 sin@40 "},
			{nil, "", "iad@35 sin@40 "},
		}},
		{"more than 15 intervals apart", 3, []batch{
			{[]Candidate{at("fra", 20)}, "", "fra@20 "},
			{[]Candidate{at("iad", 36)}, "", "iad@36 "},
		}},
		{"a city doesn't agree with itself", 3, []batch{
			{[]Candidate{at("fra", 20), at("fra", 30)}, "", "fra@20 fra@30 "},
		}},
		{"the older one arrives last", 3, []batch{
			{[]Candidate{at("iad", 25)}, "", "iad@25 "},
			{[]Candidate{at("fra", 20)}, "iad@25 fra@20 ", "iad@25 fra@20 "},
		}},
		{"one city: a run of 10 is dropped", 1, []batch{{[]Candidate{at("fra", 20)}, "", ""}}},
		{"one city: a run of 20 confirms alone", 1, []batch{
			{[]Candidate{{Region: "fra", DetectedMs: simAt(30), Run: 20}}, "fra@30 ", ""},
		}},
		{"nothing", 3, []batch{{nil, "", ""}}},
	} {
		var waiting []Candidate
		for i, b := range tc.batches {
			in := append(slices.Clone(waiting), b.add...)
			before := slices.Clone(in)
			var confirmed []Candidate
			confirmed, waiting = Agree(in, time.Minute, tc.regions)
			if names(confirmed) != b.confirmed || names(waiting) != b.rest {
				t.Errorf("%s, batch %d: confirmed %q rest %q, want %q and %q", tc.name, i, names(confirmed), names(waiting), b.confirmed, b.rest)
			}
			if !slices.Equal(in, before) {
				t.Errorf("%s: the input was changed", tc.name)
			}
		}
	}
	// The window follows the check interval.
	if confirmed, _ := Agree([]Candidate{at("fra", 20), at("iad", 90)}, 5*time.Minute, 3); len(confirmed) != 2 {
		t.Error("70 minutes apart with 5-minute checks is inside the window")
	}
}

// learned returns a model in the middle of a run, with every field set.
func learned() *RegionModel {
	r := rand.New(rand.NewPCG(1, 7))
	m, _ := Models{}.forTarget("fra", targetHash("https://example.com"))
	for i := range 100 {
		m.feed(latencyCheck{AtMs: simAt(i), TotalMs: noisy(r, 200, 0.1), TTFBMs: ptr(noisy(r, 150, 0.1))},
			detectParams{WarmFast: warmFast, WarmSlow: warmSlow, Cities: 3})
	}
	feedAll(m, 100, warmFast, warmSlow, 3, 500, 510, 505)
	return m
}

func TestReplayDoesNotMoveModels(t *testing.T) {
	ms := Models{"fra": learned()}
	want := ms.Clone()
	for _, i := range []int{102, 101, 0, -5} {
		if slow, c := ms["fra"].Observe(simAt(i), 9000, warmFast, warmSlow, 3); slow || c != nil {
			t.Errorf("check %d was judged again", i)
		}
	}
	if !reflect.DeepEqual(ms, want) {
		t.Errorf("the model moved: %+v, want %+v", *ms["fra"], *want["fra"])
	}
}

func TestModelCloneIsDeep(t *testing.T) {
	ms := Models{"fra": learned()}
	want := *learned()
	c := ms.Clone()
	feedAll(c["fra"], 200, warmFast, warmSlow, 3, 900, 900, 900)
	c["fra"].TTFB = pushLast(c["fra"].TTFB, 1, ttfbMax)
	c["iad"] = &RegionModel{}
	if len(ms) != 1 || !reflect.DeepEqual(*ms["fra"], want) {
		t.Error("changing the clone changed the original")
	}
}

func TestModelTargetChangeStartsAgain(t *testing.T) {
	ms := Models{"fra": learned()}
	last := ms["fra"].LastAtMs
	if _, restarted := ms.forTarget("fra", targetHash("https://example.com")); restarted || ms["fra"].N == 0 {
		t.Fatal("the same target started again")
	}
	m, restarted := ms.forTarget("fra", targetHash("https://example.org"))
	want := RegionModel{Target: targetHash("https://example.org"), LastAtMs: last}
	if !restarted || !reflect.DeepEqual(*m, want) || ms["fra"] != m {
		t.Errorf("got %+v", *m)
	}
}

func TestModelRoundTrip(t *testing.T) {
	ms := Models{"fra": learned(), "iad": {}, "sin": learned()}
	if m := ms["fra"]; m.S == 0 || m.Run == 0 || m.Var == 0 || len(m.Recent) != recentMax || len(m.TTFB) != ttfbMax {
		t.Fatalf("the test model leaves fields empty: %+v", *m)
	}
	ewma, cusum, err := encodeModels(ms)
	if err != nil {
		t.Fatal(err)
	}
	if got := decodeModels(ewma, cusum); !reflect.DeepEqual(got, ms) {
		t.Errorf("got %+v", got)
	}
	t.Logf("%d + %d bytes for two full cities and an empty one", len(ewma), len(cusum))
	if n := len(ewma) + len(cusum); n > 1000 {
		t.Errorf("%d bytes", n)
	}

	good := func(s string) string { return `{"fra":` + s + `}` }
	const e, c = `{"m":5,"v":0.1,"n":40}`, `{"m":5,"v":0.1,"n":40,"z":10,"l":20}`
	if got := decodeModels([]byte(good(e)), []byte(good(c))); got["fra"] == nil || got["fra"].N != 40 {
		t.Fatalf("a good model wasn't read: %+v", got)
	}
	for name, tc := range map[string][2]string{
		"empty objects":     {`{}`, `{}`},
		"SQL NULL":          {"", ""},
		"null":              {`null`, `null`},
		"not JSON":          {`{"fra":`, good(c)},
		"not an object":     {`[1,2]`, `"x"`},
		"one column only":   {good(e), `{}`},
		"other column only": {`{}`, good(c)},
		"unknown contents":  {`{"version":2}`, `{"version":2}`},
		"wrong type":        {good(`{"m":"5"}`), good(c)},
		"out of range":      {good(`{"m":1e300,"v":0.1,"n":40}`), good(c)},
		"negative variance": {good(`{"m":5,"v":-1,"n":40}`), good(c)},
		"overflow":          {good(`{"m":1e999}`), good(c)},
		"absurd sum":        {good(e), good(`{"m":5,"v":0.1,"n":40,"s":1e9,"z":10,"l":20}`)},
		"negative recent":   {good(e), good(`{"m":5,"v":0.1,"n":40,"z":10,"l":20,"c":[-1]}`)},
		"start after last":  {good(e), good(`{"m":5,"v":0.1,"n":40,"z":30,"l":20}`)},
	} {
		if got := decodeModels([]byte(tc[0]), []byte(tc[1])); got == nil || len(got) != 0 {
			t.Errorf("%s: got %+v", name, got)
		}
	}
	// A damaged city doesn't cost the others.
	if got := decodeModels([]byte(`{"fra":`+e+`,"iad":7}`), []byte(`{"fra":`+c+`,"iad":`+c+`}`)); len(got) != 1 || got["fra"] == nil {
		t.Errorf("got %+v", got)
	}
}

func TestModelNeverNaN(t *testing.T) {
	rapid.Check(t, func(t *rapid.T) {
		value := rapid.OneOf(rapid.Int32Range(0, 30_000), rapid.Int32Range(0, 2), rapid.Int32())
		warm := rapid.SampledFrom([]int{0, 1, warmDemo, warmSlow}).Draw(t, "warm")
		cities := rapid.IntRange(0, 3).Draw(t, "cities")
		m := &RegionModel{}
		at := int64(0)
		for range rapid.IntRange(1, 30).Draw(t, "levels") {
			v := value.Draw(t, "ms")
			for range rapid.IntRange(1, 40).Draw(t, "times") {
				at += rapid.Int64Range(0, 3).Draw(t, "gap")
				_, c := m.Observe(at, v, warm, warm, cities)
				if c != nil && (c.BeforeMs < 0 || c.AfterMs <= c.BeforeMs || c.ChangepointMs >= c.DetectedMs) {
					t.Fatalf("candidate %+v", *c)
				}
				if !m.valid() { // false for NaN and Inf too
					t.Fatalf("after %d ms: %+v", v, *m)
				}
			}
		}
		ewma, cusum, err := encodeModels(Models{"fra": m})
		if err != nil {
			t.Fatal(err)
		}
		if got := decodeModels(ewma, cusum); !reflect.DeepEqual(got, Models{"fra": m}) {
			t.Fatalf("got %+v, want %+v", *got["fra"], *m)
		}
	})
}

// TestReplayFile runs the models over real checks and prints every candidate, for tuning. It is skipped
// unless KA_REPLAY_CSV names a CSV file with this header and these columns, sorted by scheduled_at_ms:
//
//	monitor_id        any text
//	region            fra, iad, …; the monitor's number of cities is the number found in the file
//	scheduled_at_ms   Unix time in ms
//	total_ms          whole number
//	ttfb_ms           whole number, or empty
//	interval_s        the monitor's check interval
//	may_sleep         t or f
//
// Export only the checks that count, from psql:
//
//	\copy (SELECT r.monitor_id, r.region, (extract(epoch FROM r.scheduled_at) * 1000)::bigint AS scheduled_at_ms,
//	  r.total_ms, r.ttfb_ms, m.interval_s, m.may_sleep FROM check_results r JOIN monitors m ON m.id = r.monitor_id
//	  WHERE r.source = 'PROBE' AND r.ok AND NOT r.late AND NOT r.probe_unhealthy AND r.total_ms IS NOT NULL
//	  ORDER BY r.scheduled_at, r.region) TO 'checks.csv' CSV HEADER
//
// (one line in psql). The same-hour medians come from the file itself.
//
//	KA_REPLAY_CSV=checks.csv go test ./services/evaluator/internal/evaluator -run TestReplayFile -v
func TestReplayFile(t *testing.T) {
	path := os.Getenv("KA_REPLAY_CSV")
	if path == "" {
		t.Skip("KA_REPLAY_CSV isn't set")
	}
	f, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	replayCSV(t, f)
}

func TestReplayCSVFindsAShift(t *testing.T) {
	r := rand.New(rand.NewPCG(1, 9))
	var b strings.Builder
	b.WriteString("monitor_id,region,scheduled_at_ms,total_ms,ttfb_ms,interval_s,may_sleep\n")
	for i := range 4 * 24 * 60 {
		ms := 200.0
		if i >= 3*24*60 {
			ms = 400
		}
		for _, region := range regions3 {
			fmt.Fprintf(&b, "m1,%s,%d,%d,,60,f\n", region, simAt(i), noisy(r, ms, 0.08))
		}
	}
	if got := replayCSV(t, strings.NewReader(b.String())); got.confirmed != 3 || got.candidates != 3 {
		t.Errorf("got %+v, want 3 cities confirmed", got)
	}
}

type replayTotals struct{ checks, slow, cold, candidates, confirmed int }

func replayCSV(t *testing.T, in io.Reader) (total replayTotals) {
	rows, err := csv.NewReader(in).ReadAll()
	if err != nil {
		t.Fatal(err)
	}
	header := []string{"monitor_id", "region", "scheduled_at_ms", "total_ms", "ttfb_ms", "interval_s", "may_sleep"}
	if len(rows) == 0 || !slices.Equal(rows[0], header) {
		t.Fatalf("the header must be %v", header)
	}
	type monitor struct {
		models  Models
		watch   coldWatch
		waiting []Candidate
		history hourHistory
		cities  map[string]bool
	}
	monitors := map[string]*monitor{}
	for _, row := range rows[1:] {
		if monitors[row[0]] == nil {
			monitors[row[0]] = &monitor{models: Models{}, watch: coldWatch{}, history: hourHistory{}, cities: map[string]bool{}}
		}
		monitors[row[0]].cities[row[1]] = true
	}
	clock := func(ms int64) string { return time.UnixMilli(ms).UTC().Format("2006-01-02 15:04") }
	for n, row := range rows[1:] {
		num := func(col, bits int) int64 {
			v, err := strconv.ParseInt(row[col], 10, bits)
			if err != nil {
				t.Fatalf("row %d, %s: %v", n+2, header[col], err)
			}
			return v
		}
		mon := monitors[row[0]]
		c := latencyCheck{Region: row[1], AtMs: num(2, 64), TotalMs: int32(num(3, 32))}
		if row[4] != "" {
			c.TTFBMs = ptr(int32(num(4, 32)))
		}
		interval := time.Duration(num(5, 32)) * time.Second
		mon.history.add(c.Region, c.AtMs, c.TotalMs)
		total.checks++
		var fresh []Candidate
		for _, o := range mon.watch.Step(mon.models, c, detectParams{
			MaySleep: row[6] == "t", WarmFast: warmFast, WarmSlow: warmSlow, Cities: len(mon.cities),
		}) {
			if o.Slow {
				total.slow++
			}
			if o.Cold {
				total.cold++
			}
			if o.Candidate != nil {
				total.candidates++
				ok := SameHourOK(o.Candidate.AfterMs, mon.history.medians(o.Region, o.Candidate.DetectedMs))
				t.Logf("%s %s: candidate %s, since %s, %d → %d ms, run %d, same hour ok: %v", row[0], o.Region,
					clock(o.Candidate.DetectedMs), clock(o.Candidate.ChangepointMs), o.Candidate.BeforeMs, o.Candidate.AfterMs, o.Candidate.Run, ok)
				if ok {
					fresh = append(fresh, *o.Candidate)
				}
			}
		}
		if len(fresh) > 0 {
			var confirmed []Candidate
			confirmed, mon.waiting = Agree(append(mon.waiting, fresh...), interval, len(mon.cities))
			for _, k := range confirmed {
				total.confirmed++
				t.Logf("%s %s: CONFIRMED, since %s, %d → %d ms", row[0], k.Region, clock(k.ChangepointMs), k.BeforeMs, k.AfterMs)
			}
		}
	}
	t.Logf("%d monitors: %+v", len(monitors), total)
	return total
}

func BenchmarkObserve(b *testing.B) {
	r := rand.New(rand.NewPCG(1, 8))
	values := make([]int32, 4096)
	for i := range values {
		values[i] = noisy(r, 200, 0.1)
	}
	m := &RegionModel{}
	b.ReportAllocs()
	at := int64(0)
	for b.Loop() {
		at++
		m.Observe(at, values[at%4096], warmFast, warmSlow, 3)
	}
}
