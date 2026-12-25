package evaluator

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"math"
	"slices"
	"time"
)

// The latency models: one per monitor and city, over y = ln(total_ms). They are plain values without
// a clock, a lock or a log, owned by the goroutine that reads the stream (D106).

const (
	slowAlpha, sigmaFloor         = 0.01, 0.05
	cusumK, cusumH, clipZ         = 0.5, 12.0, 3.0
	minRun, fastRun               = 10, 5
	minRatio, fastRatio, minDelta = 1.3, 3.0, 50.0 // minDelta in ms

	oneCityRun     = 20 // the run needed when no other city can agree
	agreeIntervals = 15 // two cities agree when their candidates are at most this many intervals apart

	spikeZ, spikeRatio       = 4.0, 1.5
	fastAlpha, fastSlowAlpha = 0.1, 0.025 // the second one is for a check that was flagged

	sameHourRatioNum, sameHourRatioDen = 6, 5 // 1.2, as whole numbers so that exactly 1.2 × passes
	sameHourDays                       = 2

	recentMax, ttfbMax = 10, 20
)

// Warm-ups: checks needed before a model judges.
const (
	warmFast, warmSlow = 30, 60
	warmDemo           = 5 // both, for demo monitors (D99)
)

// RegionModel is what one monitor's checks from one city look like. The zero value is an empty model.
type RegionModel struct {
	// Stored in monitor_state.ewma.
	Mean, Var float64
	N         int
	// Stored in monitor_state.cusum.
	SlowMean, SlowVar  float64
	SlowN, Run         int
	S                  float64
	ZeroAtMs, LastAtMs int64
	Recent             []int32 // last 10 total_ms
	TTFB               []int32 // last 20 ttfb_ms
	Target             string  // targetHash of the monitor's target
}

// Candidate is a lasting slowdown seen by one city.
type Candidate struct {
	Region                    string
	ChangepointMs, DetectedMs int64
	BeforeMs, AfterMs         int32
	Run                       int  // checks since the sum was last 0 when it was found
	Confirmed                 bool // set by Agree: already returned as confirmed
}

// Models holds a monitor's models by region.
type Models map[string]*RegionModel

// Clone returns a deep copy.
func (m Models) Clone() Models {
	out := make(Models, len(m))
	for region, r := range m {
		c := *r
		c.Recent, c.TTFB = slices.Clone(r.Recent), slices.Clone(r.TTFB)
		out[region] = &c
	}
	return out
}

// targetHash is the short form of a monitor's target that is stored with its models.
func targetHash(target string) string {
	sum := sha256.Sum256([]byte(target))
	return hex.EncodeToString(sum[:6])
}

// forTarget returns the region's model, adding an empty one when there is none. A model learned from
// another target starts again; it only keeps LastAtMs, so that an older check stays ignored.
func (m Models) forTarget(region, hash string) (r *RegionModel, restarted bool) {
	r, ok := m[region]
	if !ok {
		r = &RegionModel{Target: hash}
		m[region] = r
		return r, false
	}
	if r.Target != hash {
		*r = RegionModel{Target: hash, LastAtMs: r.LastAtMs}
		return r, true
	}
	return r, false
}

// Observe judges one check that counts (PROBE, ok, on time, healthy probe) and learns from it. slow
// means this single check was unusually slow; c is set when a lasting slowdown was found. atMs is the
// scheduled time. A check that isn't newer than the last one changes nothing. cities is how many
// cities check the monitor: a single one needs a longer run, since nothing can confirm it.
func (m *RegionModel) Observe(atMs int64, totalMs int32, warmFast, warmSlow, cities int) (slow bool, c *Candidate) {
	if atMs <= m.LastAtMs || totalMs < 0 {
		return false, nil
	}
	m.LastAtMs = atMs
	totalMs = max(totalMs, 1) // ln(0) is -Inf
	m.Recent = pushLast(m.Recent, totalMs, recentMax)
	y := math.Log(float64(totalMs))
	slow = m.fast(y, float64(totalMs), warmFast)
	return slow, m.slow(atMs, y, warmSlow, cities)
}

// fast updates the single-check side of the model and scores the check against the state before it.
func (m *RegionModel) fast(y, ms float64, warm int) bool {
	if m.N == 0 {
		m.Mean, m.Var, m.N = y, 0, 1
		return false
	}
	d := y - m.Mean
	z := d / max(math.Sqrt(m.Var), sigmaFloor)
	usual := math.Exp(m.Mean)
	slow := m.N >= warm && z > spikeZ && ms >= spikeRatio*usual && ms-usual >= minDelta
	w := fastAlpha
	if slow {
		w = fastSlowAlpha
	}
	m.Mean += w * d
	m.Var = (1 - w) * (m.Var + w*d*d)
	m.N++
	return slow
}

// slow updates the CUSUM side of the model with one check.
func (m *RegionModel) slow(atMs int64, y float64, warm, cities int) *Candidate {
	if m.SlowN == 0 {
		m.SlowMean, m.SlowVar, m.SlowN, m.ZeroAtMs = y, 0, 1, atMs
		return nil
	}
	m.SlowN++
	sd := max(math.Sqrt(m.SlowVar), sigmaFloor)
	d := y - m.SlowMean
	if m.SlowN <= warm {
		m.ZeroAtMs, m.Run = atMs, 0
	} else {
		m.S = max(0, m.S+clamp(d/sd, -clipZ, clipZ)-cusumK) // one spike adds at most 2.5
		if m.S == 0 {
			m.ZeroAtMs, m.Run = atMs, 0
		} else {
			m.Run++
		}
		if m.S > cusumH {
			before, after := math.Exp(m.SlowMean), median(m.Recent, m.Run)
			long := m.Run >= minRun || (m.Run >= fastRun && after >= fastRatio*before)
			if cities <= 1 {
				long = m.Run >= oneCityRun // S is at most 2.5 × 19 before that, so the reset below can't come first
			}
			if long && after >= minRatio*before && after-before >= minDelta { // big enough to matter
				// A run can begin with a few normal checks, which pull the median down. The last 5 are the new level.
				after = max(after, median(m.Recent, fastRun))
				c := &Candidate{ChangepointMs: m.ZeroAtMs, DetectedMs: atMs, BeforeMs: int32(math.Round(before)), AfterMs: int32(math.Round(after)), Run: m.Run}
				m.SlowMean, m.S, m.ZeroAtMs, m.Run = math.Log(after), 0, atMs, 0
				m.SlowN = max(1, warm-20) // learn the new level before judging again
				return c
			}
			if m.S > 4*cusumH {
				m.S, m.ZeroAtMs, m.Run = 0, atMs, 0
			}
		}
	}
	a := max(slowAlpha, 1/float64(m.SlowN))
	if m.S > cusumH/2 {
		a = 0 // don't learn the slowdown as normal while deciding
	}
	step := d
	if m.SlowN > min(20, warm) { // while judging, one check can't drag the baseline
		step = clamp(d, -clipZ*sd, clipZ*sd)
	}
	m.SlowMean += a * step
	m.SlowVar = (1 - a) * (m.SlowVar + a*step*step)
	return nil
}

// Agree confirms candidates of one monitor that at least two cities found within 15 check intervals of
// each other. It keeps nothing itself. The caller holds one list per monitor and, for every batch with
// new candidates (after SameHourOK), calls
//
//	confirmed, waiting = Agree(append(waiting, new...), interval, cities)
//
// confirmed has each candidate once: the ones to insert, count and report now. rest is the next
// waiting list: every candidate still inside the window, also those already confirmed (marked), so that
// a third city that is a few checks later joins them. Anything more than 15 intervals older than the
// newest candidate is dropped. There is no clock: an old candidate stays, harmlessly, until the next
// one arrives. Like the models, the new list replaces the old one only after the commit. It isn't
// saved, so a failover can lose a waiting candidate.
//
// With one city nothing can agree: a run of 20 confirms by itself, a shorter one (found while the
// monitor had more cities) is dropped, and nothing waits. The caller sends no message for these.
func Agree(cs []Candidate, interval time.Duration, regions int) (confirmed []Candidate, rest []Candidate) {
	if regions <= 1 {
		for _, c := range cs {
			if !c.Confirmed && c.Run >= oneCityRun {
				c.Confirmed = true
				confirmed = append(confirmed, c)
			}
		}
		return confirmed, nil
	}
	window := agreeIntervals * interval.Milliseconds()
	var newest int64
	for _, c := range cs {
		newest = max(newest, c.DetectedMs)
	}
	for _, c := range cs {
		if !c.Confirmed && slices.ContainsFunc(cs, func(o Candidate) bool {
			return o.Region != c.Region && max(o.DetectedMs-c.DetectedMs, c.DetectedMs-o.DetectedMs) <= window
		}) {
			c.Confirmed = true
			confirmed = append(confirmed, c)
		}
		if newest-c.DetectedMs <= window {
			rest = append(rest, c)
		}
	}
	return confirmed, rest
}

// SameHourOK reports whether after is at least 1.2 × the highest median of the same hour on earlier
// days. With fewer than 2 medians it is false: a first evening peak looks like a slowdown.
func SameHourOK(after int32, medians []float64) bool {
	days, highest := 0, 0.0
	for _, v := range medians {
		if v >= 0 && !math.IsInf(v, 0) { // also false for NaN
			days++
			highest = max(highest, v)
		}
	}
	return days >= sameHourDays && sameHourRatioDen*float64(after) >= sameHourRatioNum*highest
}

func clamp(v, lo, hi float64) float64 { return max(lo, min(hi, v)) }

// median returns the median of the last n values, or of all when there are fewer; 0 for none.
func median(vs []int32, n int) float64 {
	n = min(n, len(vs))
	if n <= 0 {
		return 0
	}
	var buf [ttfbMax]int32
	s := append(buf[:0], vs[len(vs)-n:]...)
	slices.Sort(s)
	if n%2 == 1 {
		return float64(s[n/2])
	}
	return (float64(s[n/2-1]) + float64(s[n/2])) / 2
}

// pushLast appends v and keeps the last limit values.
func pushLast(vs []int32, v int32, limit int) []int32 {
	if len(vs) < limit {
		return append(vs, v)
	}
	copy(vs, vs[len(vs)-limit+1:])
	vs = vs[:limit]
	vs[limit-1] = v
	return vs
}

// The stored forms, by region. Short keys: every monitor's row is rewritten once a minute.
type ewmaJSON struct {
	Mean float64 `json:"m"`
	Var  float64 `json:"v"`
	N    int     `json:"n"`
}

type cusumJSON struct {
	Mean   float64 `json:"m"`
	Var    float64 `json:"v"`
	N      int     `json:"n"`
	Run    int     `json:"r,omitempty"`
	S      float64 `json:"s,omitempty"`
	ZeroAt int64   `json:"z"`
	LastAt int64   `json:"l"`
	Recent []int32 `json:"c,omitempty"`
	TTFB   []int32 `json:"t,omitempty"`
	Target string  `json:"h,omitempty"`
}

// encodeModels returns the values for monitor_state.ewma and monitor_state.cusum.
func encodeModels(m Models) (ewma, cusum []byte, err error) {
	es, cs := make(map[string]ewmaJSON, len(m)), make(map[string]cusumJSON, len(m))
	for region, r := range m {
		es[region] = ewmaJSON{r.Mean, r.Var, r.N}
		cs[region] = cusumJSON{r.SlowMean, r.SlowVar, r.SlowN, r.Run, r.S, r.ZeroAtMs, r.LastAtMs, r.Recent, r.TTFB, r.Target}
	}
	if ewma, err = json.Marshal(es); err != nil {
		return nil, nil, err
	}
	if cusum, err = json.Marshal(cs); err != nil {
		return nil, nil, err
	}
	return ewma, cusum, nil
}

// decodeModels reads the two columns back. A region that is missing or damaged in either of them is
// left out, so its model starts empty; it never fails.
func decodeModels(ewma, cusum []byte) Models {
	var es, cs map[string]json.RawMessage
	out := Models{}
	if json.Unmarshal(ewma, &es) != nil || json.Unmarshal(cusum, &cs) != nil {
		return out
	}
	for region, raw := range cs {
		var e ewmaJSON
		var c cusumJSON
		if json.Unmarshal(raw, &c) != nil || es[region] == nil || json.Unmarshal(es[region], &e) != nil {
			continue
		}
		r := &RegionModel{e.Mean, e.Var, e.N, c.Mean, c.Var, c.N, c.Run, c.S, c.ZeroAt, c.LastAt, c.Recent, c.TTFB, c.Target}
		if r.valid() {
			out[region] = r
		}
	}
	return out
}

// valid reports whether Observe could have produced the model. ln of the largest int32 is 21.5.
func (m *RegionModel) valid() bool {
	mean := func(v float64) bool { return v >= -0.01 && v <= 21.6 }
	variance := func(v float64) bool { return v >= 0 && v <= 500 }
	negative := func(v int32) bool { return v < 0 }
	return mean(m.Mean) && mean(m.SlowMean) && variance(m.Var) && variance(m.SlowVar) &&
		m.N >= 0 && m.SlowN >= 0 && m.Run >= 0 && m.S >= 0 && m.S <= 4*cusumH &&
		m.ZeroAtMs >= 0 && m.ZeroAtMs <= m.LastAtMs &&
		len(m.Recent) <= recentMax && len(m.TTFB) <= ttfbMax &&
		!slices.ContainsFunc(m.Recent, negative) && !slices.ContainsFunc(m.TTFB, negative)
}
