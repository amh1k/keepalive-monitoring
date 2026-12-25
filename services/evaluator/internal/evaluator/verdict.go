package evaluator

// Verdict is a round's quorum verdict.
type Verdict string

const (
	Up       Verdict = "UP"
	Degraded Verdict = "DEGRADED"
	Down     Verdict = "DOWN"
	Unknown  Verdict = "UNKNOWN"
)

// Vote is one region's settled result in a round. Eligible is false for late votes, votes from an
// unhealthy probe and PROBE_UNAVAILABLE entries.
type Vote struct {
	Region     string
	OK         bool
	Eligible   bool
	TotalMs    *int32
	ErrorClass string
	Cert       *Cert // nil when the check saw none, and for votes restored from Postgres
}

// Decide applies spec 8.1 to a round with expected regions and the given quorum.
func Decide(expected, quorum int, votes []Vote) (v Verdict, reporting, failures int) {
	for _, vt := range votes {
		if !vt.Eligible {
			continue
		}
		reporting++
		if !vt.OK {
			failures++
		}
	}
	switch {
	case reporting < min(2, expected):
		return Unknown, reporting, failures
	case failures >= quorum:
		return Down, reporting, failures
	case failures > 0:
		return Degraded, reporting, failures
	default:
		return Up, reporting, failures
	}
}
