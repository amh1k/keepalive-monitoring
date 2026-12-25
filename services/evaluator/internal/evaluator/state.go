package evaluator

import (
	"slices"
	"time"
)

// MonitorConfig is the part of a monitor the state machine needs.
type MonitorConfig struct {
	UserID                              string
	FailureThreshold, RecoveryThreshold int
	Name, Target                        string // for alert payloads; Target is "" for HEARTBEAT
	TLSWarnDays                         int
	IsDemo                              bool
	Type                                string // the database's monitor_type
	Paused                              bool
	IntervalS                           int
	MaySleep                            bool
	FollowRedirects                     bool
}

// watchesLatency reports whether the monitor's checks have a speed worth comparing.
func (c MonitorConfig) watchesLatency() bool {
	return !c.Paused && (c.Type == "HTTP" || c.Type == "KEYWORD")
}

// RegionChip is the latest eligible vote of one region.
type RegionChip struct {
	OK bool
	Ms *int32
}

// MonitorState mirrors a monitor_state row plus whether an incident is open.
type MonitorState struct {
	Verdict                        Verdict
	VerdictSince                   time.Time
	ConsecutiveDown, ConsecutiveUp int
	LastRoundAt                    time.Time
	Regions                        map[string]RegionChip
	OpenIncident                   bool
}

// IncidentOpen describes an incident to open.
type IncidentOpen struct {
	FirstFailureAt time.Time
	ErrorClass     string
	FailingRegions []string
}

// Effect is what applying a round does to incidents.
type Effect struct {
	Open    *IncidentOpen
	Resolve bool
}

// Apply folds one decided round into a monitor's state. applied is false, and nothing changes, when
// the round is not newer than LastRoundAt.
func Apply(s MonitorState, cfg MonitorConfig, r *Round) (next MonitorState, eff Effect, applied bool) {
	at := time.UnixMilli(r.Key.ScheduledAtMs)
	if !s.LastRoundAt.IsZero() && !at.After(s.LastRoundAt) {
		return s, Effect{}, false
	}
	next = s
	next.LastRoundAt = at

	next.Regions = make(map[string]RegionChip, len(r.ExpectedRegions))
	for _, reg := range r.ExpectedRegions {
		if reg == heartbeatRegion {
			continue // not a city: a cron job has no chips
		}
		if c, ok := s.Regions[reg]; ok {
			next.Regions[reg] = c
		}
		if v, ok := r.Settled[reg]; ok && v.Eligible {
			next.Regions[reg] = RegionChip{OK: v.OK, Ms: v.TotalMs}
		}
	}

	switch r.Verdict {
	case Up, Degraded:
		next.ConsecutiveUp++
		next.ConsecutiveDown = 0
	case Down:
		next.ConsecutiveDown++
		next.ConsecutiveUp = 0
	default: // UNKNOWN holds counters and the displayed verdict (D11)
		return next, Effect{}, true
	}
	if r.Verdict != s.Verdict {
		next.Verdict = r.Verdict
		next.VerdictSince = at
		if r.UnjudgedAtMs > 0 { // the run failed at its deadline, not at the second look
			next.VerdictSince = time.UnixMilli(r.UnjudgedAtMs)
		}
	}

	switch {
	case r.Verdict == Down && next.ConsecutiveDown >= cfg.FailureThreshold && !next.OpenIncident:
		eff.Open = incidentFrom(r, next.VerdictSince)
		next.OpenIncident = true
	case next.ConsecutiveUp >= cfg.RecoveryThreshold && next.OpenIncident:
		eff.Resolve = true
		next.OpenIncident = false
	}
	return next, eff, true
}

func incidentFrom(r *Round, since time.Time) *IncidentOpen {
	counts := map[string]int{}
	var regions []string
	for reg, v := range r.Settled {
		if v.Eligible && !v.OK {
			counts[v.ErrorClass]++
			regions = append(regions, reg)
		}
	}
	slices.Sort(regions)
	best, bestN := "", 0
	for c, n := range counts {
		if n > bestN || (n == bestN && c < best) {
			best, bestN = c, n
		}
	}
	return &IncidentOpen{FirstFailureAt: since, ErrorClass: best, FailingRegions: regions}
}
