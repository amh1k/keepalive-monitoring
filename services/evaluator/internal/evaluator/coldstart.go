package evaluator

import (
	"maps"
	"slices"
	"time"
)

const (
	coldRatio, coldDelta = 3.0, 500.0 // first byte: times the median, and ms above it
	coldWaitShare        = 0.8        // of total_ms spent waiting for the first byte
	normalRatio          = 1.5        // below this × the median, a check is normal
	coldIdle             = 5 * time.Minute
	coldHistory          = 5 // first-byte times needed before the median means anything
)

// latencyCheck is one result that counts: source PROBE, ok, on time and from a healthy probe.
type latencyCheck struct {
	Region  string
	AtMs    int64 // scheduled time, the same for every city of a round
	TotalMs int32
	TTFBMs  *int32 // nil for TCP and TLS checks, which are never cold starts
}

// detectParams is what the monitor's config says about its checks.
type detectParams struct {
	TargetHash         string // targetHash(target)
	MaySleep           bool
	WarmFast, WarmSlow int // warmFast and warmSlow, or warmDemo for both
	Cities             int
}

// checkOutcome says what became of a check. Without Cold it was fed to the model.
type checkOutcome struct {
	Region    string
	AtMs      int64
	Cold      bool // a confirmed cold start: set is_cold_start
	Slow      bool // unusually slow: is_anomaly
	Candidate *Candidate
}

// coldWatch is one monitor's memory between two checks: per city the last check, and the slow one that
// waits to be confirmed as a cold start. It lives in memory next to the monitor's Models, with the same
// owner (the goroutine that reads the stream) and the same rule: change a Clone and keep it only after
// the commit. It is never saved. After a failover it is empty: a check that was waiting stays an
// ordinary stored result that no model has seen.
type coldWatch map[string]coldCity

type coldCity struct {
	atMs    int64
	normal  bool
	waiting bool
	check   latencyCheck // the one that waits
}

// Clone returns a deep copy.
func (w coldWatch) Clone() coldWatch {
	out := make(coldWatch, len(w))
	maps.Copy(out, w) // TTFBMs is shared, but nothing writes through it
	return out
}

// Step takes a monitor's next check and returns what was decided, in the order it was decided: nothing
// while the check waits (or was seen before), else one outcome for it, and before that one for this
// city's waiting check; after it come other cities' checks that it confirmed as cold starts. An
// outcome can therefore belong to a row that an earlier batch inserted. Step does all the feeding: the
// caller must not call Observe itself.
func (w coldWatch) Step(ms Models, c latencyCheck, p detectParams) (out []checkOutcome) {
	m, restarted := ms.forTarget(c.Region, p.TargetHash)
	if restarted {
		delete(w, c.Region)
	}
	city := w[c.Region]
	if c.AtMs <= m.LastAtMs || c.AtMs <= city.atMs || c.TotalMs < 0 {
		return nil
	}
	next := coldCity{atMs: c.AtMs, normal: m.normalFirstByte(c)}
	switch {
	case city.waiting && next.normal:
		out = append(out, m.skipCold(city.check), m.feed(c, p))
	case city.waiting:
		out = append(out, m.feed(city.check, p), m.feed(c, p))
	case !m.maybeCold(c, p.MaySleep):
		out = append(out, m.feed(c, p))
	case w.normalElsewhere(c):
		out = append(out, m.skipCold(c))
	default:
		next.waiting, next.check = true, c
	}
	w[c.Region] = next
	if next.normal {
		for _, region := range slices.Sorted(maps.Keys(w)) {
			if o := w[region]; o.waiting && o.atMs == c.AtMs {
				other, _ := ms.forTarget(region, p.TargetHash)
				out = append(out, other.skipCold(o.check))
				o.waiting, o.check = false, latencyCheck{}
				w[region] = o
			}
		}
	}
	return out
}

func (w coldWatch) normalElsewhere(c latencyCheck) bool {
	for region, o := range w {
		if region != c.Region && o.atMs == c.AtMs && o.normal {
			return true
		}
	}
	return false
}

func (m *RegionModel) feed(c latencyCheck, p detectParams) checkOutcome {
	o := checkOutcome{Region: c.Region, AtMs: c.AtMs}
	o.Slow, o.Candidate = m.Observe(c.AtMs, c.TotalMs, p.WarmFast, p.WarmSlow, p.Cities)
	if o.Candidate != nil {
		o.Candidate.Region = c.Region
	}
	if c.TTFBMs != nil && *c.TTFBMs >= 0 {
		m.TTFB = pushLast(m.TTFB, *c.TTFBMs, ttfbMax)
	}
	return o
}

// skipCold notes that a cold start was seen, without learning from it.
func (m *RegionModel) skipCold(c latencyCheck) checkOutcome {
	m.LastAtMs = max(m.LastAtMs, c.AtMs)
	return checkOutcome{Region: c.Region, AtMs: c.AtMs, Cold: true}
}

// maybeCold reports whether the check looks like the first request to a host that was asleep.
func (m *RegionModel) maybeCold(c latencyCheck, maySleep bool) bool {
	if c.TTFBMs == nil || len(m.TTFB) < coldHistory {
		return false
	}
	ttfb, usual := float64(*c.TTFBMs), median(m.TTFB, ttfbMax)
	return ttfb >= coldRatio*usual && ttfb-usual >= coldDelta && ttfb >= coldWaitShare*float64(c.TotalMs) &&
		(maySleep || c.AtMs-m.LastAtMs >= coldIdle.Milliseconds())
}

func (m *RegionModel) normalFirstByte(c latencyCheck) bool {
	return c.TTFBMs != nil && len(m.TTFB) >= coldHistory &&
		float64(*c.TTFBMs) < normalRatio*median(m.TTFB, ttfbMax)
}
