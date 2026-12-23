package checks

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptrace"
	"net/netip"
	"net/url"
	"strconv"
	"sync"
	"time"

	"github.com/amh1k/keepalive-monitoring/pkg/kapb"
)

const (
	MaxBodyBytes   = 1 << 20
	KeywordWindow  = 64 << 10
	MaxErrorDetail = 512
	MaxRedirects   = 3
)

const defaultTimeout = 30 * time.Second

// Options configures HTTP, TCP and TLS. The zero value is safe for production.
type Options struct {
	Guard     *Guard                                                            // nil = NewGuard(nil)
	Lookup    func(ctx context.Context, host string) ([]netip.Addr, error)      // nil = net.DefaultResolver.LookupNetIP(ctx, "ip", host)
	Dial      func(ctx context.Context, network, addr string) (net.Conn, error) // tests only; nil = net.Dialer
	RootCAs   *x509.CertPool                                                    // tests only; nil = system roots
	UserAgent string
	Region    string
}

// run holds the state of one check. Transport hooks run on other goroutines, so every
// field is guarded by mu; once done is set, late hooks change nothing.
type run struct {
	opts  Options
	start time.Time

	mu         sync.Mutex
	done       bool
	phase      string
	dnsMs      *int32
	connectMs  *int32
	tlsMs      *int32
	ttfbMs     *int32
	resolvedIP string
	tlsStart   time.Time
	readyAt    time.Time // connection (and TLS) ready: ttfb counts from here
}

// newRun applies the option defaults and bounds ctx by the spec's timeout.
func newRun(ctx context.Context, spec *kapb.CheckSpec, opts Options) (*run, context.Context, context.CancelFunc) {
	if opts.Guard == nil {
		opts.Guard = NewGuard(nil)
	}
	if opts.Lookup == nil {
		opts.Lookup = func(ctx context.Context, host string) ([]netip.Addr, error) {
			return net.DefaultResolver.LookupNetIP(ctx, "ip", host)
		}
	}
	if opts.Dial == nil {
		opts.Dial = (&net.Dialer{}).DialContext
	}
	r := &run{opts: opts, start: time.Now()}
	timeout := time.Duration(spec.GetTimeoutMs()) * time.Millisecond
	if timeout <= 0 {
		timeout = defaultTimeout
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	return r, ctx, cancel
}

func ms(d time.Duration) *int32 {
	v := int32(d.Milliseconds())
	return &v
}

func (r *run) set(f func()) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if !r.done {
		f()
	}
}

func (r *run) currentPhase() string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.phase
}

// dial resolves, guards every address, then connects. Each hop dials anew (keep-alives
// are off), so the timings describe the final hop.
func (r *run) dial(ctx context.Context, network, addr string) (net.Conn, error) {
	host, portStr, err := net.SplitHostPort(addr)
	if err != nil {
		return nil, err
	}
	port, err := strconv.ParseUint(portStr, 10, 16)
	if err != nil {
		return nil, err
	}
	r.set(func() {
		r.phase, r.dnsMs, r.connectMs, r.tlsMs, r.ttfbMs, r.resolvedIP = phaseDNS, nil, nil, nil, nil, ""
	})

	start := time.Now()
	var ips []netip.Addr
	if ip, perr := netip.ParseAddr(host); perr == nil {
		ips = []netip.Addr{ip}
	} else {
		ips, err = r.opts.Lookup(ctx, host)
		if err == nil && len(ips) == 0 {
			err = &net.DNSError{Err: "no addresses", Name: host, IsNotFound: true}
		}
	}
	r.set(func() { r.dnsMs = ms(time.Since(start)) })
	if err != nil {
		return nil, &classErr{classifyDNS(err), err}
	}
	for _, ip := range ips {
		if err := r.opts.Guard.Check(ip); err != nil {
			return nil, &classErr{BlockedUnsafeTarget, fmt.Errorf("%s resolves to %s: %w", host, ip, err)}
		}
	}

	r.set(func() { r.phase = phaseConnect })
	start = time.Now()
	for _, ip := range ips {
		var conn net.Conn
		ap := netip.AddrPortFrom(ip.Unmap(), uint16(port))
		conn, err = r.opts.Dial(ctx, network, ap.String())
		if err == nil {
			r.set(func() {
				r.connectMs = ms(time.Since(start))
				r.resolvedIP = ap.Addr().String()
				r.readyAt = time.Now()
				r.phase = phaseTTFB
			})
			return conn, nil
		}
		if ctx.Err() != nil {
			break
		}
	}
	return nil, &classErr{classifyDial(err), err}
}

// HTTP runs one HTTP or KEYWORD check. It fills ok, status_code, error_class, error_detail, timings,
// resolved_ip, tls_not_before_ms, tls_not_after_ms, tls_issuer and tls_host; the caller fills the identity fields.
func HTTP(ctx context.Context, spec *kapb.CheckSpec, opts Options) *kapb.CheckResult {
	r, ctx, cancel := newRun(ctx, spec, opts)
	defer cancel()
	res := &kapb.CheckResult{}
	fail := func(class, detail string) *kapb.CheckResult { return r.fail(res, class, detail) }

	req, err := newRequest(ctx, spec, opts)
	if err != nil {
		return fail(UnknownError, err.Error())
	}

	tr := &http.Transport{
		Proxy:                  nil,
		DialContext:            r.dial,
		TLSClientConfig:        &tls.Config{RootCAs: opts.RootCAs},
		DisableKeepAlives:      true,
		ForceAttemptHTTP2:      true,
		MaxResponseHeaderBytes: 64 << 10,
	}
	defer tr.CloseIdleConnections()
	client := &http.Client{
		Transport: tr,
		CheckRedirect: func(next *http.Request, via []*http.Request) error {
			if !spec.GetFollowRedirects() {
				return http.ErrUseLastResponse
			}
			if len(via) > MaxRedirects {
				return errTooManyRedirects
			}
			// The API refuses this port in a target (D88), but only the probe sees where a redirect goes.
			if p, _ := strconv.Atoi(next.URL.Port()); p == 25 {
				return &classErr{BlockedUnsafeTarget, errMailPort}
			}
			return nil
		},
	}

	trace := &httptrace.ClientTrace{
		TLSHandshakeStart: func() {
			r.set(func() { r.phase, r.tlsStart = phaseTLS, time.Now() })
		},
		TLSHandshakeDone: func(_ tls.ConnectionState, err error) {
			if err != nil {
				return
			}
			r.set(func() {
				r.tlsMs = ms(time.Since(r.tlsStart))
				r.readyAt = time.Now()
				r.phase = phaseTTFB
			})
		},
		GotFirstResponseByte: func() {
			r.set(func() { r.ttfbMs = ms(time.Since(r.readyAt)) })
		},
	}
	req = req.WithContext(httptrace.WithClientTrace(ctx, trace))

	resp, err := client.Do(req)
	if err != nil {
		return fail(classify(err, r.currentPhase()), err.Error())
	}
	defer resp.Body.Close()
	r.set(func() { r.phase = phaseBody })
	res.StatusCode = int32(resp.StatusCode)
	if resp.TLS != nil && len(resp.TLS.PeerCertificates) > 0 {
		setCertificate(res, resp.TLS.PeerCertificates[0])
		u := resp.Request.URL       // the last one, after redirects
		host := resp.TLS.ServerName // like u's host, but an international name is in its ASCII form
		if host == "" {             // an IP address
			host = u.Hostname()
		}
		res.TlsHost = CertHost(host, u.Port())
	}

	body, err := io.ReadAll(io.LimitReader(resp.Body, MaxBodyBytes))
	if err != nil {
		return fail(classify(err, phaseBody), err.Error())
	}

	if !statusOK(resp.StatusCode, spec.GetExpectStatus()) {
		class := HTTPUnexpectedStatus
		switch {
		case resp.StatusCode >= 500:
			class = HTTP5xx
		case resp.StatusCode >= 400:
			class = HTTP4xx
		}
		detail := Sanitize(string(body[:min(len(body), MaxErrorDetail)]), MaxErrorDetail)
		if detail == "" {
			detail = fmt.Sprintf("HTTP %d", resp.StatusCode)
		}
		return fail(class, detail)
	}

	if kw := spec.GetKeyword(); kw != "" {
		found := bytes.Contains(body[:min(len(body), KeywordWindow)], []byte(kw))
		if spec.GetKeywordMustBeAbsent() && found {
			return fail(KeywordPresent, fmt.Sprintf("forbidden keyword %q found in the first 64 KiB of the body", kw))
		}
		if !spec.GetKeywordMustBeAbsent() && !found {
			return fail(KeywordMissing, fmt.Sprintf("keyword %q not found in the first 64 KiB of the body", kw))
		}
	}

	if limit := spec.GetMaxLatencyMs(); limit > 0 {
		if took := time.Since(r.start).Milliseconds(); took > int64(limit) {
			return fail(LatencyExceeded, fmt.Sprintf("responded in %d ms, over the %d ms limit", took, limit))
		}
	}

	res.Ok = true
	return r.finish(res)
}

func (r *run) fail(res *kapb.CheckResult, class, detail string) *kapb.CheckResult {
	res.Ok = false
	res.ErrorClass = class
	res.ErrorDetail = Sanitize(detail, MaxErrorDetail)
	if res.ErrorDetail == "" {
		res.ErrorDetail = class
	}
	return r.finish(res)
}

func (r *run) finish(res *kapb.CheckResult) *kapb.CheckResult {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.done = true
	res.Timings = &kapb.Timings{
		DnsMs:     r.dnsMs,
		ConnectMs: r.connectMs,
		TlsMs:     r.tlsMs,
		TtfbMs:    r.ttfbMs,
		TotalMs:   ms(time.Since(r.start)),
	}
	res.ResolvedIp = r.resolvedIP
	return res
}

func newRequest(ctx context.Context, spec *kapb.CheckSpec, opts Options) (*http.Request, error) {
	u, err := url.Parse(spec.GetTarget())
	if err != nil {
		return nil, fmt.Errorf("invalid target URL: %w", err)
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return nil, errors.New("target URL must use http or https")
	}
	method := spec.GetMethod()
	if method == "" {
		method = http.MethodGet
	}
	var body io.Reader
	if len(spec.GetBody()) > 0 {
		body = bytes.NewReader(spec.GetBody())
	}
	req, err := http.NewRequestWithContext(ctx, method, u.String(), body)
	if err != nil {
		return nil, err
	}
	for k, v := range spec.GetHeaders() {
		req.Header.Set(k, v)
	}
	req.Header.Set("User-Agent", opts.UserAgent)
	req.Header.Set("X-Keepalive-Region", opts.Region)
	return req, nil
}

func statusOK(code int, ranges []*kapb.StatusRange) bool {
	if len(ranges) == 0 {
		return code >= 200 && code <= 399
	}
	for _, rg := range ranges {
		if int32(code) >= rg.GetFrom() && int32(code) <= rg.GetTo() {
			return true
		}
	}
	return false
}
