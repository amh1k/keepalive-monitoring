package evaluator

import (
	"strings"
	"testing"
	"time"
)

func TestDiagnose(t *testing.T) {
	two, all := []string{"fra", "iad"}, []string{"fra", "iad", "sin"}
	family := map[string]string{
		"DNS_NXDOMAIN":           "DNS lookups fail, so clients can't find the server.",
		"DNS_TIMEOUT":            "DNS lookups fail, so clients can't find the server.",
		"TCP_REFUSED":            "The server refuses connections: nothing is listening on that port.",
		"TCP_TIMEOUT":            "DNS works, but connections time out before the server answers.",
		"TCP_RESET":              "The connection is reset by the server or a device on the way.",
		"TLS_HANDSHAKE":          "DNS and TCP connect work, so the server is reachable, but the TLS handshake fails.",
		"TLS_EXPIRED":            "The TLS certificate has expired, so browsers refuse the site.",
		"TLS_UNTRUSTED":          "The TLS certificate isn't trusted by browsers.",
		"TLS_HOSTNAME":           "The TLS certificate doesn't match the host name.",
		"HTTP_5XX":               "The server answers, but with 5xx errors: the application is failing.",
		"HTTP_4XX":               "The server answers with a status the monitor doesn't expect.",
		"HTTP_UNEXPECTED_STATUS": "The server answers with a status the monitor doesn't expect.",
		"TIMEOUT_TTFB":           "The server accepts the connection but doesn't answer in time.",
		"TIMEOUT_BODY":           "The server starts answering but the body doesn't finish in time.",
		"LATENCY_EXCEEDED":       "It answers correctly, but slower than the monitor's limit.",
		"KEYWORD_MISSING":        "The page loads, but the expected text is missing.",
		"KEYWORD_PRESENT":        "The page loads, but it contains text it shouldn't.",
	}
	for class, sentence := range family {
		got := Diagnose(class, two, all)
		want := "Failing from 2 of 3 regions (fra, iad) with " + class + ". " + sentence
		if got != want {
			t.Errorf("%s: %q, want %q", class, got, want)
		}
	}
	cases := []struct {
		class             string
		failing, expected []string
		want              string
	}{
		{"TLS_HANDSHAKE", two, all, "Failing from 2 of 3 regions (fra, iad) with TLS_HANDSHAKE. DNS and TCP connect work, so the server is reachable, but the TLS handshake fails."},
		{"HTTP_5XX", all, all, "Down in all 3 regions with HTTP_5XX. The server answers, but with 5xx errors: the application is failing."},
		{"WEIRD_THING", two, all, "Failing from 2 of 3 regions (fra, iad) with WEIRD_THING."},
		{"", two, all, "Failing from 2 of 3 regions (fra, iad)."},
		{"", all, all, "Down in all 3 regions."},
	}
	for _, c := range cases {
		if got := Diagnose(c.class, c.failing, c.expected); got != c.want {
			t.Errorf("Diagnose(%q, %v, %v) = %q, want %q", c.class, c.failing, c.expected, got, c.want)
		}
	}
	many := make([]string, 600)
	for i := range many {
		many[i] = "region-" + strings.Repeat("x", 5)
	}
	if got := Diagnose(strings.Repeat("Z", 128), many[:500], many); len(got) > 2000 {
		t.Fatalf("%d bytes", len(got))
	}
}

func TestRecoveredSummary(t *testing.T) {
	at := time.Date(2026, 12, 22, 10, 0, 20, 0, time.UTC)
	if got := RecoveredSummary(at, at.Add(190*time.Second), "HTTP_5XX"); got != "Recovered after 3 min 10 s. It was failing with HTTP_5XX." {
		t.Fatalf("%q", got)
	}
	if got := RecoveredSummary(at, at.Add(45*time.Second), "TCP_TIMEOUT"); got != "Recovered after 45 s. It was failing with TCP_TIMEOUT." {
		t.Fatalf("%q", got)
	}
	if got := RecoveredSummary(at, at.Add(45*time.Second), ""); got != "Recovered after 45 s." {
		t.Fatalf("%q", got)
	}
}
