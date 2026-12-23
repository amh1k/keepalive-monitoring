package evaluator

import (
	"fmt"
	"strings"
	"time"
	"unicode/utf8"
)

// maxSummary is the incidents.summary CHECK limit.
const maxSummary = 2000

// familySentence explains an error class in one sentence (D51); "" when there is none.
func familySentence(class string) string {
	switch {
	case strings.HasPrefix(class, "DNS_"):
		return "DNS lookups fail, so clients can't find the server."
	}
	switch class {
	case "TCP_REFUSED":
		return "The server refuses connections: nothing is listening on that port."
	case "TCP_TIMEOUT":
		return "DNS works, but connections time out before the server answers."
	case "TCP_RESET":
		return "The connection is reset by the server or a device on the way."
	case "TLS_HANDSHAKE":
		return "DNS and TCP connect work, so the server is reachable, but the TLS handshake fails."
	case "TLS_EXPIRED":
		return "The TLS certificate has expired, so browsers refuse the site."
	case "TLS_UNTRUSTED":
		return "The TLS certificate isn't trusted by browsers."
	case "TLS_HOSTNAME":
		return "The TLS certificate doesn't match the host name."
	case "HTTP_5XX":
		return "The server answers, but with 5xx errors: the application is failing."
	case "HTTP_4XX", "HTTP_UNEXPECTED_STATUS":
		return "The server answers with a status the monitor doesn't expect."
	case "TIMEOUT_TTFB":
		return "The server accepts the connection but doesn't answer in time."
	case "TIMEOUT_BODY":
		return "The server starts answering but the body doesn't finish in time."
	case "LATENCY_EXCEEDED":
		return "It answers correctly, but slower than the monitor's limit."
	case "KEYWORD_MISSING":
		return "The page loads, but the expected text is missing."
	case "KEYWORD_PRESENT":
		return "The page loads, but it contains text it shouldn't."
	}
	return ""
}

// Diagnose is the plain-English diagnosis of an incident (D51, spec 4.3), stored in
// incidents.summary and sent in the alert payload.
func Diagnose(errorClass string, failing, expected []string) string {
	with := "."
	if errorClass != "" {
		with = " with " + errorClass + "."
	}
	all := len(expected) > 0 && len(failing) >= len(expected)
	if all {
		for _, r := range expected {
			found := false
			for _, f := range failing {
				if f == r {
					found = true
					break
				}
			}
			if !found {
				all = false
				break
			}
		}
	}
	var s string
	if all {
		s = fmt.Sprintf("Down in all %d regions%s", len(expected), with)
	} else {
		s = fmt.Sprintf("Failing from %d of %d regions (%s)%s", len(failing), len(expected), strings.Join(failing, ", "), with)
	}
	if f := familySentence(errorClass); f != "" {
		s += " " + f
	}
	return truncate(s, maxSummary)
}

// RecoveredSummary is the summary of a RECOVERED alert: "Recovered after 3 min 10 s. It was
// failing with HTTP_5XX."
func RecoveredSummary(openedAt, resolvedAt time.Time, errorClass string) string {
	s := "Recovered after " + humanDuration(resolvedAt.Sub(openedAt)) + "."
	if errorClass != "" {
		s += " It was failing with " + errorClass + "."
	}
	return truncate(s, maxSummary)
}

// heartbeatMissed is the error class of a missed run (stream.proto). The other one a cron job has is
// HEARTBEAT_FAILED.
const heartbeatMissed = "HEARTBEAT_MISSED"

func clock(t time.Time) string { return t.UTC().Format("15:04 UTC") }

// DiagnoseHeartbeat is Diagnose for a cron job. at is the round's time: the deadline that passed, or
// when the job reported the failure.
func DiagnoseHeartbeat(errorClass string, at time.Time) string {
	if errorClass == heartbeatMissed {
		return "No ping by " + clock(at) + ". The job may not have run, or it stopped before the ping."
	}
	return "The job reported a failure at " + clock(at) + "."
}

// DiagnoseUnjudged is DiagnoseHeartbeat for a missed run that couldn't be judged at its deadline.
func DiagnoseUnjudged(deadline time.Time) string {
	return "No ping by " + clock(deadline) + ". We couldn't receive pings around that time, so one may have been lost. None has come since."
}

// RecoveredHeartbeat is RecoveredSummary for a cron job. errorClass is the incident's: what opened
// it, and so what the DOWN message said. since is its first failure, the deadline of a missed run.
func RecoveredHeartbeat(errorClass string, since, pingAt time.Time) string {
	if errorClass == heartbeatMissed {
		return "Pinged again at " + clock(pingAt) + ", after " + outageLength(since, pingAt) + "."
	}
	return "The job succeeded at " + clock(pingAt) + "."
}

// outageLength says how long from until to lasted: "36 minutes", "1 hour 40 minutes", "3 days". It
// counts between the minutes that clock shows, so that it agrees with the times in the messages.
func outageLength(from, to time.Time) string {
	count := func(n int64, unit string) string {
		if n == 1 {
			return "1 " + unit
		}
		return fmt.Sprintf("%d %ss", n, unit)
	}
	pair := func(n int64, unit string, rest int64, small string) string {
		if rest == 0 {
			return count(n, unit)
		}
		return count(n, unit) + " " + count(rest, small)
	}
	m := int64(to.Truncate(time.Minute).Sub(from.Truncate(time.Minute)) / time.Minute)
	switch {
	case m < 1:
		return "less than a minute"
	case m < 60:
		return count(m, "minute")
	case m < 24*60:
		return pair(m/60, "hour", m%60, "minute")
	}
	h := (m + 30) / 60
	return pair(h/24, "day", h%24, "hour")
}

func humanDuration(d time.Duration) string {
	sec := int64(max(d, 0).Round(time.Second) / time.Second)
	switch {
	case sec < 60:
		return fmt.Sprintf("%d s", sec)
	case sec < 3600:
		if sec%60 == 0 {
			return fmt.Sprintf("%d min", sec/60)
		}
		return fmt.Sprintf("%d min %d s", sec/60, sec%60)
	default:
		m := (sec % 3600) / 60
		if m == 0 {
			return fmt.Sprintf("%d h", sec/3600)
		}
		return fmt.Sprintf("%d h %d min", sec/3600, m)
	}
}

// truncate cuts s to at most n bytes on a rune boundary.
func truncate(s string, n int) string {
	if len(s) <= n {
		return s
	}
	s = s[:n]
	for !utf8.ValidString(s) {
		s = s[:len(s)-1]
	}
	return s
}
