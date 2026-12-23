package evaluator

import (
	"context"
	"fmt"
	"net/url"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/amh1k/keepalive-monitoring/pkg/checks"
	"github.com/amh1k/keepalive-monitoring/pkg/kapb"
)

// Cert is the certificate one check saw. NotBefore is zero when unknown (an old probe).
type Cert struct {
	NotAfter, NotBefore time.Time
	Issuer              string
	Host                string // checks.CertHost of the address that showed it; "" when unknown
}

// certOf returns the certificate of a result, or nil. One that is untrusted or for another host
// isn't the monitor's certificate, so its dates say nothing about when that one expires.
func certOf(r *kapb.CheckResult) *Cert {
	if r.GetTlsNotAfterMs() <= 0 || r.GetErrorClass() == checks.TLSUntrusted || r.GetErrorClass() == checks.TLSHostname {
		return nil
	}
	c := &Cert{NotAfter: time.UnixMilli(r.GetTlsNotAfterMs()).UTC(), Issuer: checks.CleanIssuer(r.GetTlsIssuer()),
		Host: checks.ParseCertHost(r.GetTlsHost())}
	if ms := r.GetTlsNotBeforeMs(); ms > 0 {
		c.NotBefore = time.UnixMilli(ms).UTC()
	}
	return c
}

// EarliestCert returns the certificate that expires first among the votes that count. Cities can
// see different ones while a renewed certificate is rolled out.
func EarliestCert(r *Round) (Cert, bool) {
	var best *Cert
	for _, reg := range r.ExpectedRegions {
		v := r.Settled[reg]
		if v.Eligible && v.Cert != nil && (best == nil || v.Cert.NotAfter.Before(best.NotAfter)) {
			best = v.Cert
		}
	}
	if best == nil {
		return Cert{}, false
	}
	return *best, true
}

const day = 24 * time.Hour

// CertStep returns the most urgent warning step (days before expiry) that applies now. The first
// step is at most a third of the certificate's lifetime (D81).
func CertStep(now time.Time, c Cert, warnDays int) (days int, ok bool) {
	left := c.NotAfter.Sub(now)
	if left <= 0 {
		return 0, false // expired: the check itself fails with TLS_EXPIRED
	}
	first := warnDays
	if !c.NotBefore.IsZero() {
		first = min(first, max(1, int(c.NotAfter.Sub(c.NotBefore)/day/3)))
	}
	for _, d := range []int{1, 3, first} { // most urgent first
		if d <= first && left <= time.Duration(d)*day {
			return d, true
		}
	}
	return 0, false
}

// roundCert is an applied round and its certificate.
type roundCert struct {
	Applied
	Cert Cert
}

// latestCerts returns, per known monitor, the certificate of its newest round that closed here and
// has one. A round older than the monitor's state is skipped: its certificate may be replaced since.
func latestCerts(applied []Applied, closed map[RoundKey]bool) []roundCert {
	var out []roundCert
	at := map[string]int{} // monitor → index in out
	for _, a := range applied {
		k := a.Round.Key
		if !a.Known || !closed[k] || a.State.LastRoundAt.After(time.UnixMilli(k.ScheduledAtMs)) {
			continue
		}
		c, ok := EarliestCert(a.Round)
		if !ok {
			continue
		}
		if i, seen := at[k.MonitorID]; seen {
			out[i] = roundCert{a, c}
			continue
		}
		at[k.MonitorID] = len(out)
		out = append(out, roundCert{a, c})
	}
	return out
}

// certWarning names one warning: certificate and step, for every channel of the monitor.
type certWarning struct{ MonitorID, Key string }

// certRetry is how long a committed warning isn't tried again. Trying again now and then reaches a
// channel that was added or verified since; the unique outbox key stops repeats for the others.
const certRetry = time.Hour

type warnedCert struct {
	key string
	at  time.Time
}

// warnedCerts holds each monitor's last committed warning, so that not every round tries an insert.
type warnedCerts map[string]warnedCert

func (w warnedCerts) has(c certWarning, now time.Time) bool {
	e, ok := w[c.MonitorID]
	return ok && e.key == c.Key && now.Sub(e.at) < certRetry
}

// add records committed warnings and drops the ones that are due again.
func (w warnedCerts) add(cs []certWarning, now time.Time) {
	if len(cs) == 0 {
		return
	}
	for mon, e := range w {
		if now.Sub(e.at) >= certRetry {
			delete(w, mon)
		}
	}
	for _, c := range cs {
		w[c.MonitorID] = warnedCert{c.Key, now}
	}
}

// queueCertWarnings queues the warnings that are due at now. It returns the outbox rows written and
// the warnings tried; the caller remembers those once the transaction is committed.
func queueCertWarnings(ctx context.Context, tx pgx.Tx, certs []roundCert, now time.Time, warned warnedCerts) (int, []certWarning, error) {
	rows := 0
	var tried []certWarning
	for _, c := range certs {
		if c.Config.IsDemo {
			continue
		}
		step, ok := CertStep(now, c.Cert, c.Config.TLSWarnDays)
		if !ok {
			continue
		}
		mon := c.Round.Key.MonitorID
		w := certWarning{mon, fmt.Sprintf("cert:%s:%d:%d", mon, c.Cert.NotAfter.Unix(), step)}
		if warned.has(w, now) {
			continue
		}
		n, err := queueNotice(ctx, tx, mon, c.Config.UserID, w.Key, certNotice(mon, c.Config, c.Cert, step, now), c.Round.Traceparent)
		if err != nil {
			return 0, nil, err
		}
		rows += n
		tried = append(tried, w)
	}
	return rows, tried, nil
}

// ownCertHost is the checks.CertHost that an HTTP monitor's own address has when it isn't redirected; ""
// when that can't be told, as for an international name that isn't stored in its ASCII form.
func ownCertHost(target string) string {
	u, err := url.Parse(strings.TrimSpace(target))
	if err != nil {
		return ""
	}
	port := u.Port()
	if u.Scheme != "https" { // the certificate can't be from this port
		port = ""
	}
	return checks.CertHost(u.Hostname(), port)
}

// certNotice words a warning with the time that is really left, which can be less than the step:
// a monitor added two days before expiry gets step 3.
func certNotice(monitorID string, cfg MonitorConfig, c Cert, step int, now time.Time) Notice {
	left := c.NotAfter.Sub(now)
	days := int((left + day - 1) / day) // rounded up: 13 days and 23 hours is "14 days"
	in := fmt.Sprintf("in %d days", days)
	switch {
	case left < day/2:
		in = "in less than 12 hours"
	case days == 1:
		in = "in 1 day"
	}
	host := hostOf(cfg.Target)
	name := host
	if name == "" {
		name = cfg.Name
	}
	on := c.NotAfter.UTC().Format("2 January 2006 at 15:04 UTC")
	facts := []Fact{{"Expires", on}}
	redirect := ""
	final := "" // the certificate's host, when it isn't known to be the monitor's
	if own := ownCertHost(cfg.Target); cfg.FollowRedirects && cfg.Type != "TLS" && (c.Host == "" || c.Host != own) {
		if c.Host != "" {
			facts = append(facts, Fact{"Certificate for", c.Host})
			final = c.Host
		}
		if c.Host != "" && own != "" {
			redirect = " The monitored address on " + name + " redirects there."
			name = c.Host
		} else {
			name += " or the address it redirects to"
		}
	}
	var issuer any
	if c.Issuer != "" {
		facts = append(facts, Fact{"Issued by", c.Issuer})
		issuer = c.Issuer
	}
	data := map[string]any{
		"notAfter": c.NotAfter.UTC().Format(time.RFC3339), "daysLeft": days, "warningStepDays": step, "issuer": issuer,
	}
	if final != "" {
		data["certificateHost"] = final
	}
	return Notice{
		Event:   "CERT_EXPIRY",
		Monitor: PayloadMonitor{ID: monitorID, Name: cfg.Name, Host: host},
		Summary: fmt.Sprintf("The certificate for %s expires %s, on %s.%s", name, in, on, redirect),
		At:      now.UTC().Format(time.RFC3339),
		Facts:   facts,
		Data:    data,
	}
}
