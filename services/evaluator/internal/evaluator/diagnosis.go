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
