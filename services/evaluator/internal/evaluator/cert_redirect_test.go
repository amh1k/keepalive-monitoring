package evaluator

import (
	"strings"
	"testing"
	"time"

	"github.com/amh1k/keepalive-monitoring/pkg/kapb"
)

func TestCertNoticeNamesTheHostOfTheCertificate(t *testing.T) {
	now := time.Date(2026, 12, 22, 10, 0, 0, 0, time.UTC)
	const expires = " expires in 14 days, on 5 January 2027 at 10:00 UTC."
	const either = "The certificate for example.com or the address it redirects to" + expires
	for _, c := range []struct {
		name, target, host string
		noFollow           bool
		want, fact         string
	}{
		{"same host", "https://Example.com/x", "example.com", false, "The certificate for example.com" + expires, ""},
		{"same host and port", "https://example.com:8443/", "example.com:8443", false, "The certificate for example.com" + expires, ""},
		{"http to https", "http://example.com:8080/", "example.com", false, "The certificate for example.com" + expires, ""},
		{"other host", "https://example.com/x?token=secret", "www.example.com", false,
			"The certificate for www.example.com" + expires + " The monitored address on example.com redirects there.", "www.example.com"},
		{"other port", "https://example.com/", "example.com:8443", false,
			"The certificate for example.com:8443" + expires + " The monitored address on example.com redirects there.", "example.com:8443"},
		{"redirects not followed", "https://example.com/", "", true, "The certificate for example.com" + expires, ""},
		{"old probe", "https://example.com/", "", false, either, ""},
		{"markup", "https://example.com/", "<script>", false, either, ""},
		{"newline", "https://example.com/", "www.example.com\nevil", false, either, ""},
		{"too long", "https://example.com/", strings.Repeat("a", 300), false, either, ""},
		{"own name can't be compared", "https://münchen.de/", "xn--mnchen-3ya.de", false,
			"The certificate for münchen.de or the address it redirects to" + expires, "xn--mnchen-3ya.de"},
	} {
		r := &kapb.CheckResult{TlsNotAfterMs: ptr(now.Add(14 * day).UnixMilli()), TlsHost: c.host}
		cfg := MonitorConfig{Name: "Shop", Type: "HTTP", Target: c.target, FollowRedirects: !c.noFollow}
		n := certNotice("m", cfg, *certOf(r), 14, now)
		if n.Summary != c.want {
			t.Errorf("%s:\n got %s\nwant %s", c.name, n.Summary, c.want)
		}
		if n.Monitor.Host != hostOf(c.target) {
			t.Errorf("%s: monitor host %q", c.name, n.Monitor.Host)
		}
		fact := ""
		for _, f := range n.Facts {
			if f.Label == "Certificate for" {
				fact = f.Value
			}
		}
		if data, _ := n.Data["certificateHost"].(string); fact != c.fact || data != c.fact {
			t.Errorf("%s: fact %q and data %q, want %q", c.name, fact, data, c.fact)
		}
	}
}

func TestEarliestCertKeepsItsHost(t *testing.T) {
	at := time.Unix(1_800_000_000, 0)
	r := &Round{ExpectedRegions: regions3, Settled: map[string]Vote{
		"fra": {Eligible: true, Cert: &Cert{NotAfter: at.Add(60 * day), Host: "eu.example.com"}},
		"iad": {Eligible: true, Cert: &Cert{NotAfter: at.Add(5 * day), Host: "us.example.com"}},
		"sin": {Eligible: true, Cert: &Cert{NotAfter: at.Add(5 * day), Host: "ap.example.com"}},
	}}
	if c, ok := EarliestCert(r); !ok || c.Host != "us.example.com" {
		t.Fatalf("%+v", c)
	}
}

// --- database tests ---

func TestCertWarningAfterARedirect(t *testing.T) {
	e := newEnv(t)
	mon, user := e.newMonitor(t, 2)
	e.exec(t, `UPDATE monitors SET follow_redirects = true WHERE id = $1`, mon)
	ch := e.channel(t, user, "SLACK", true, false)
	e.policy(t, mon, ch, user, "CERT_EXPIRY")
	now := testNow()
	notAfter := now.Add(10 * day)
	l := e.certLeader(t, now)
	round := func(n int, host string) []*kapb.ResultEntry {
		es := withCert(roundEntries(mon, sched(n), true), notAfter, "R11")
		for _, en := range es {
			en.Result.TlsHost = host
		}
		return es
	}
	l.feed(t, round(1, "www.example.com")...)
	l.now = now.Add(2 * time.Hour)
	l.feed(t, round(2, "eu.example.com")...) // the same expiry: no second warning
	e.wantKeys(t, user, certKeys(mon, notAfter, 14, ch)...)
	p := e.outbox(t, user)[0].Payload
	checkPayloadShape(t, p, "notice_payload_cert.json")
	if s := p["summary"].(string); !strings.HasPrefix(s, "The certificate for www.example.com expires in 10 days, on ") ||
		!strings.HasSuffix(s, " The monitored address on example.com redirects there.") || p["monitor"].(map[string]any)["host"] != "example.com" {
		t.Fatalf("payload %v", p)
	}
}
