package checks

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"errors"
	"fmt"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"sync/atomic"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/amh1k/keepalive-monitoring/pkg/kapb"
)

// ---- helpers ----

func loopGuard() *Guard {
	return NewGuard([]netip.Prefix{netip.MustParsePrefix("127.0.0.0/8"), netip.MustParsePrefix("::1/128")})
}

// fakeLookup resolves every name in m, and anything else to 127.0.0.1.
func fakeLookup(m map[string]string) func(context.Context, string) ([]netip.Addr, error) {
	return func(_ context.Context, host string) ([]netip.Addr, error) {
		if ip, ok := m[host]; ok {
			return []netip.Addr{netip.MustParseAddr(ip)}, nil
		}
		return []netip.Addr{netip.MustParseAddr("127.0.0.1")}, nil
	}
}

func testOpts() Options {
	return Options{Guard: loopGuard(), Lookup: fakeLookup(nil), UserAgent: "KeepaliveBot/2 (+https://test)", Region: "fra"}
}

func spec(url string) *kapb.CheckSpec {
	return &kapb.CheckSpec{Type: kapb.CheckSpec_TYPE_HTTP, Target: url, Method: "GET", TimeoutMs: 2000}
}

type testCA struct {
	cert *x509.Certificate
	key  *ecdsa.PrivateKey
	pool *x509.CertPool
}

func newCA(t *testing.T) *testCA {
	t.Helper()
	key, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	tmpl := &x509.Certificate{
		SerialNumber:          big.NewInt(1),
		Subject:               pkix.Name{CommonName: "Keepalive Test CA"},
		NotBefore:             time.Now().Add(-48 * time.Hour),
		NotAfter:              time.Now().Add(48 * time.Hour),
		IsCA:                  true,
		BasicConstraintsValid: true,
		KeyUsage:              x509.KeyUsageCertSign,
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	cert, _ := x509.ParseCertificate(der)
	pool := x509.NewCertPool()
	pool.AddCert(cert)
	return &testCA{cert: cert, key: key, pool: pool}
}

func (ca *testCA) leaf(t *testing.T, name string, notAfter time.Time) tls.Certificate {
	t.Helper()
	key, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	tmpl := &x509.Certificate{
		SerialNumber: big.NewInt(time.Now().UnixNano()),
		Subject:      pkix.Name{CommonName: name},
		DNSNames:     []string{name},
		NotBefore:    time.Now().Add(-24 * time.Hour),
		NotAfter:     notAfter,
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, ca.cert, &key.PublicKey, ca.key)
	if err != nil {
		t.Fatal(err)
	}
	return tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key}
}

func tlsServer(t *testing.T, cert tls.Certificate, h http.Handler) *httptest.Server {
	t.Helper()
	srv := httptest.NewUnstartedServer(h)
	srv.TLS = &tls.Config{Certificates: []tls.Certificate{cert}}
	srv.StartTLS()
	t.Cleanup(srv.Close)
	return srv
}

func port(t *testing.T, rawURL string) string {
	t.Helper()
	i := strings.LastIndex(rawURL, ":")
	return rawURL[i+1:]
}

func okHandler(w http.ResponseWriter, _ *http.Request) { fmt.Fprint(w, "hello world") }

func assertSet(t *testing.T, name string, p *int32) {
	t.Helper()
	if p == nil {
		t.Errorf("%s unset", name)
	}
}

// ---- tests ----

func TestUpWithPhaseTimings(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(okHandler))
	defer srv.Close()
	r := HTTP(context.Background(), spec(srv.URL), testOpts())
	if !r.Ok || r.StatusCode != 200 || r.ErrorClass != "" {
		t.Fatalf("got ok=%v status=%d class=%q detail=%q", r.Ok, r.StatusCode, r.ErrorClass, r.ErrorDetail)
	}
	tm := r.Timings
	assertSet(t, "dns_ms", tm.DnsMs)
	assertSet(t, "connect_ms", tm.ConnectMs)
	assertSet(t, "ttfb_ms", tm.TtfbMs)
	assertSet(t, "total_ms", tm.TotalMs)
	if tm.TlsMs != nil {
		t.Error("tls_ms set for plain HTTP")
	}
	if tm.TotalMs != nil && tm.TtfbMs != nil && *tm.TotalMs < *tm.TtfbMs {
		t.Errorf("total %d < ttfb %d", *tm.TotalMs, *tm.TtfbMs)
	}
	if r.ResolvedIp != "127.0.0.1" {
		t.Errorf("resolved_ip %q", r.ResolvedIp)
	}
}

func TestHTTPSRecordsTLSAndCertificate(t *testing.T) {
	ca := newCA(t)
	notAfter := time.Now().Add(24 * time.Hour).Truncate(time.Second)
	srv := tlsServer(t, ca.leaf(t, "app.test", notAfter), http.HandlerFunc(okHandler))
	opts := testOpts()
	opts.RootCAs = ca.pool
	r := HTTP(context.Background(), spec("https://app.test:"+port(t, srv.URL)+"/"), opts)
	if !r.Ok {
		t.Fatalf("class=%q detail=%q", r.ErrorClass, r.ErrorDetail)
	}
	assertSet(t, "tls_ms", r.Timings.TlsMs)
	if r.TlsNotAfterMs == nil || *r.TlsNotAfterMs != notAfter.UnixMilli() {
		t.Errorf("tls_not_after_ms = %v, want %d", r.TlsNotAfterMs, notAfter.UnixMilli())
	}
	if r.TlsIssuer != "Keepalive Test CA" {
		t.Errorf("tls_issuer %q", r.TlsIssuer)
	}
}

func TestHTTPReturnsCertificateDates(t *testing.T) {
	ca := newCA(t)
	leaf := ca.leaf(t, "app.test", time.Now().Add(24*time.Hour))
	cert, err := x509.ParseCertificate(leaf.Certificate[0])
	if err != nil {
		t.Fatal(err)
	}
	opts := testOpts()
	opts.RootCAs = ca.pool
	for _, status := range []int{200, 503} { // a failing site still shows its certificate
		srv := tlsServer(t, leaf, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(status) }))
		r := HTTP(context.Background(), spec("https://app.test:"+port(t, srv.URL)+"/"), opts)
		if r.Ok != (status == 200) || r.StatusCode != int32(status) {
			t.Fatalf("HTTP %d: ok=%v class=%q detail=%q", status, r.Ok, r.ErrorClass, r.ErrorDetail)
		}
		if r.GetTlsNotBeforeMs() != cert.NotBefore.UnixMilli() || r.GetTlsNotAfterMs() != cert.NotAfter.UnixMilli() || r.TlsIssuer != "Keepalive Test CA" {
			t.Errorf("HTTP %d: certificate fields: %v", status, r)
		}
	}
	plain := httptest.NewServer(http.HandlerFunc(okHandler))
	defer plain.Close()
	r := HTTP(context.Background(), spec(plain.URL), opts)
	if !r.Ok || r.TlsNotBeforeMs != nil || r.TlsNotAfterMs != nil || r.TlsIssuer != "" {
		t.Errorf("http://: %v", r)
	}
}

func TestCleanIssuer(t *testing.T) {
	for in, want := range map[string]string{
		"R11":                          "R11",
		"":                             "",
		" Bad\xff\x00\r\n\x1b CA\x7f ": "Bad CA",
		"a\u202eb\u2028c\u0085":        "abc",
		strings.Repeat("é", 101):       strings.Repeat("é", 100),
		strings.Repeat("a", 100):       strings.Repeat("a", 100),
	} {
		if got := CleanIssuer(in); got != want {
			t.Errorf("CleanIssuer(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestErrorClasses(t *testing.T) {
	ca := newCA(t)
	day := 24 * time.Hour

	plain := func(h http.HandlerFunc) string {
		s := httptest.NewServer(h)
		t.Cleanup(s.Close)
		return s.URL
	}
	closedPort := func() string {
		l, _ := net.Listen("tcp", "127.0.0.1:0")
		addr := l.Addr().String()
		l.Close()
		return "http://" + addr + "/"
	}()
	garbage := func() string {
		l, _ := net.Listen("tcp", "127.0.0.1:0")
		t.Cleanup(func() { l.Close() })
		go func() {
			for {
				c, err := l.Accept()
				if err != nil {
					return
				}
				c.Write([]byte("this is not TLS at all\r\n\r\n"))
				time.Sleep(50 * time.Millisecond)
				c.Close()
			}
		}()
		return "https://app.test:" + port(t, l.Addr().String()) + "/"
	}()
	blockForever := func(ctx context.Context, _ string) ([]netip.Addr, error) {
		<-ctx.Done()
		return nil, ctx.Err()
	}

	cases := []struct {
		name  string
		url   string
		mod   func(*kapb.CheckSpec, *Options)
		class string
	}{
		{"unknown host", "http://nope.test/", func(_ *kapb.CheckSpec, o *Options) {
			o.Lookup = func(context.Context, string) ([]netip.Addr, error) {
				return nil, &net.DNSError{Err: "no such host", Name: "nope.test", IsNotFound: true}
			}
		}, DNSNXDomain},
		{"resolver failure", "http://nope.test/", func(_ *kapb.CheckSpec, o *Options) {
			o.Lookup = func(context.Context, string) ([]netip.Addr, error) {
				return nil, &net.DNSError{Err: "server misbehaving", Name: "nope.test", IsTemporary: true}
			}
		}, DNSServFail},
		{"dns hangs", "http://slow.test/", func(s *kapb.CheckSpec, o *Options) { s.TimeoutMs = 200; o.Lookup = blockForever }, DNSTimeout},
		{"nothing listening", closedPort, nil, TCPRefused},
		{"connect hangs", "http://app.test/", func(s *kapb.CheckSpec, o *Options) {
			s.TimeoutMs = 200
			o.Dial = func(ctx context.Context, _, _ string) (net.Conn, error) { <-ctx.Done(); return nil, ctx.Err() }
		}, TCPTimeout},
		{"reset", plain(func(w http.ResponseWriter, _ *http.Request) {
			c, _, err := w.(http.Hijacker).Hijack()
			if err != nil {
				return
			}
			c.(*net.TCPConn).SetLinger(0)
			c.Close()
		}), nil, TCPReset},
		{"self-signed", func() string {
			s := httptest.NewTLSServer(http.HandlerFunc(okHandler))
			t.Cleanup(s.Close)
			return s.URL
		}(), nil, TLSUntrusted},
		{"wrong name", "https://app.test:" + port(t, tlsServer(t, ca.leaf(t, "other.test", time.Now().Add(day)), http.HandlerFunc(okHandler)).URL) + "/",
			func(_ *kapb.CheckSpec, o *Options) { o.RootCAs = ca.pool }, TLSHostname},
		{"expired", "https://app.test:" + port(t, tlsServer(t, ca.leaf(t, "app.test", time.Now().Add(-day)), http.HandlerFunc(okHandler)).URL) + "/",
			func(_ *kapb.CheckSpec, o *Options) { o.RootCAs = ca.pool }, TLSExpired},
		{"not TLS", garbage, func(_ *kapb.CheckSpec, o *Options) { o.RootCAs = ca.pool }, TLSHandshake},
		{"503", plain(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(503); fmt.Fprint(w, "down") }), nil, HTTP5xx},
		{"404", plain(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(404); fmt.Fprint(w, "nope") }), nil, HTTP4xx},
		{"302 outside expect", plain(func(w http.ResponseWriter, r *http.Request) { http.Redirect(w, r, "/elsewhere", 302) }),
			func(s *kapb.CheckSpec, _ *Options) { s.ExpectStatus = []*kapb.StatusRange{{From: 200, To: 299}} }, HTTPUnexpectedStatus},
		{"headers late", plain(func(w http.ResponseWriter, r *http.Request) {
			select {
			case <-time.After(2 * time.Second):
			case <-r.Context().Done():
			}
		}), func(s *kapb.CheckSpec, _ *Options) { s.TimeoutMs = 200 }, TimeoutTTFB},
		{"body stalls", plain(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(200)
			fmt.Fprint(w, "partial")
			w.(http.Flusher).Flush()
			select {
			case <-time.After(2 * time.Second):
			case <-r.Context().Done():
			}
		}), func(s *kapb.CheckSpec, _ *Options) { s.TimeoutMs = 300 }, TimeoutBody},
		{"slow", plain(func(w http.ResponseWriter, _ *http.Request) { time.Sleep(150 * time.Millisecond); okHandler(w, nil) }),
			func(s *kapb.CheckSpec, _ *Options) { s.MaxLatencyMs = 50 }, LatencyExceeded},
		{"keyword absent", plain(okHandler), func(s *kapb.CheckSpec, _ *Options) { s.Keyword = "goodbye" }, KeywordMissing},
		{"keyword present", plain(okHandler), func(s *kapb.CheckSpec, _ *Options) { s.Keyword = "hello"; s.KeywordMustBeAbsent = true }, KeywordPresent},
		{"private target", "http://internal.test/", func(_ *kapb.CheckSpec, o *Options) {
			o.Guard = nil
			o.Lookup = fakeLookup(map[string]string{"internal.test": "10.0.0.1"})
		}, BlockedUnsafeTarget},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			t.Parallel()
			s, o := spec(c.url), testOpts()
			if c.mod != nil {
				c.mod(s, &o)
			}
			r := HTTP(context.Background(), s, o)
			if r.Ok || r.ErrorClass != c.class {
				t.Fatalf("ok=%v class=%q want %q (detail %q)", r.Ok, r.ErrorClass, c.class, r.ErrorDetail)
			}
			if r.ErrorDetail == "" {
				t.Error("empty error_detail")
			}
			tm := r.Timings
			switch c.class {
			case DNSNXDomain, DNSServFail, DNSTimeout:
				if tm.ConnectMs != nil || tm.TlsMs != nil || tm.TtfbMs != nil {
					t.Errorf("phases after DNS set: %v", tm)
				}
			case TCPRefused, TCPTimeout, BlockedUnsafeTarget:
				if tm.ConnectMs != nil || tm.TlsMs != nil || tm.TtfbMs != nil {
					t.Errorf("phases after connect set: %v", tm)
				}
			case TLSUntrusted, TLSHostname, TLSExpired, TLSHandshake:
				if tm.ConnectMs == nil || tm.TlsMs != nil || tm.TtfbMs != nil {
					t.Errorf("tls failure timings: %v", tm)
				}
			case HTTP5xx, HTTP4xx, LatencyExceeded, KeywordMissing, KeywordPresent, TimeoutBody:
				if tm.TtfbMs == nil {
					t.Errorf("ttfb unset: %v", tm)
				}
			case TimeoutTTFB:
				if tm.ConnectMs == nil || tm.TtfbMs != nil {
					t.Errorf("ttfb timeout timings: %v", tm)
				}
			}
			if tm.TotalMs == nil {
				t.Error("total_ms unset")
			}
		})
	}
}

func TestRedirectsAreNotFollowedByDefault(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "/elsewhere", http.StatusFound)
	}))
	defer srv.Close()
	r := HTTP(context.Background(), spec(srv.URL), testOpts())
	if !r.Ok || r.StatusCode != 302 {
		t.Fatalf("ok=%v status=%d class=%q", r.Ok, r.StatusCode, r.ErrorClass)
	}
}

func TestEveryRedirectHopIsChecked(t *testing.T) {
	var srvURL string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/evil":
			http.Redirect(w, r, "http://evil.test:"+port(t, srvURL)+"/", http.StatusFound)
		case r.URL.Path == "/mail":
			http.Redirect(w, r, "http://mail.test:"+r.URL.RawQuery+"/", http.StatusFound)
		case strings.HasPrefix(r.URL.Path, "/hop/"):
			var n int
			fmt.Sscanf(r.URL.Path, "/hop/%d", &n)
			if n == 0 {
				okHandler(w, r)
				return
			}
			http.Redirect(w, r, fmt.Sprintf("/hop/%d", n-1), http.StatusFound)
		default:
			okHandler(w, r)
		}
	}))
	defer srv.Close()
	srvURL = srv.URL
	opts := testOpts()
	opts.Lookup = fakeLookup(map[string]string{"evil.test": "10.0.0.7"})

	s := spec(srv.URL + "/evil")
	s.FollowRedirects = true
	if r := HTTP(context.Background(), s, opts); r.ErrorClass != BlockedUnsafeTarget {
		t.Errorf("evil hop: class %q detail %q", r.ErrorClass, r.ErrorDetail)
	}

	// The API refuses port 25 in a target; a redirect must not be a way around it.
	opts.Lookup = func(context.Context, string) ([]netip.Addr, error) {
		t.Error("the mail port's host was looked up")
		return nil, errors.New("unreachable")
	}
	for _, p := range []string{"25", "025"} {
		s = spec(srv.URL + "/mail?" + p)
		s.FollowRedirects = true
		if r := HTTP(context.Background(), s, opts); r.ErrorClass != BlockedUnsafeTarget {
			t.Errorf("hop to port %s: class %q detail %q", p, r.ErrorClass, r.ErrorDetail)
		}
	}

	s = spec(srv.URL + "/hop/3")
	s.FollowRedirects = true
	if r := HTTP(context.Background(), s, opts); !r.Ok || r.StatusCode != 200 {
		t.Errorf("3 hops: ok=%v class %q", r.Ok, r.ErrorClass)
	}

	s = spec(srv.URL + "/hop/4")
	s.FollowRedirects = true
	if r := HTTP(context.Background(), s, opts); r.ErrorClass != TooManyRedirects {
		t.Errorf("4 hops: class %q detail %q", r.ErrorClass, r.ErrorDetail)
	}
}

func TestKeywordOnlySearchesTheFirst64KiB(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		fmt.Fprint(w, strings.Repeat("a", 70000)+"needle")
	}))
	defer srv.Close()
	s := spec(srv.URL)
	s.Keyword = "needle"
	if r := HTTP(context.Background(), s, testOpts()); r.ErrorClass != KeywordMissing {
		t.Fatalf("class %q", r.ErrorClass)
	}
}

func TestBodyReadStopsAt1MiB(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		chunk := make([]byte, 64<<10)
		for i := 0; i < 320; i++ {
			if _, err := w.Write(chunk); err != nil {
				return
			}
			time.Sleep(2 * time.Millisecond)
		}
	}))
	defer srv.Close()
	s := spec(srv.URL)
	s.TimeoutMs = 10000
	start := time.Now()
	r := HTTP(context.Background(), s, testOpts())
	if !r.Ok {
		t.Fatalf("class %q detail %q", r.ErrorClass, r.ErrorDetail)
	}
	if d := time.Since(start); d > 2*time.Second {
		t.Fatalf("took %v", d)
	}
}

func TestErrorDetailIsSanitized(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(500)
		w.Write([]byte("\x00\xffboom" + strings.Repeat("x", 2000)))
	}))
	defer srv.Close()
	r := HTTP(context.Background(), spec(srv.URL), testOpts())
	d := r.ErrorDetail
	if r.ErrorClass != HTTP5xx || !utf8.ValidString(d) || strings.ContainsRune(d, 0) || len(d) > MaxErrorDetail || !strings.HasPrefix(d, "boom") {
		t.Fatalf("class %q detail (%d bytes) %q", r.ErrorClass, len(d), d)
	}
}

func TestBotHeadersCannotBeOverridden(t *testing.T) {
	var ua, region, custom atomic.Value
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ua.Store(r.UserAgent())
		region.Store(r.Header.Get("X-Keepalive-Region"))
		custom.Store(r.Header.Get("X-Custom"))
	}))
	defer srv.Close()
	s := spec(srv.URL)
	s.Headers = map[string]string{"User-Agent": "x", "x-keepalive-region": "x", "X-Custom": "yes"}
	opts := testOpts()
	HTTP(context.Background(), s, opts)
	if ua.Load() != opts.UserAgent || region.Load() != "fra" || custom.Load() != "yes" {
		t.Fatalf("ua %v region %v custom %v", ua.Load(), region.Load(), custom.Load())
	}
}

func TestEnvironmentProxyIsIgnored(t *testing.T) {
	var proxied atomic.Int32
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		proxied.Add(1)
		okHandler(w, nil)
	}))
	defer proxy.Close()
	t.Setenv("HTTP_PROXY", proxy.URL)
	t.Setenv("http_proxy", proxy.URL)
	t.Setenv("NO_PROXY", "")
	srv := httptest.NewServer(http.HandlerFunc(okHandler))
	defer srv.Close()
	r := HTTP(context.Background(), spec("http://target.test:"+port(t, srv.URL)+"/"), testOpts())
	if !r.Ok || proxied.Load() != 0 {
		t.Fatalf("ok=%v proxied=%d", r.Ok, proxied.Load())
	}
}

func TestEveryCheckOpensAFreshConnection(t *testing.T) {
	var conns atomic.Int32
	srv := httptest.NewUnstartedServer(http.HandlerFunc(okHandler))
	srv.Config.ConnState = func(_ net.Conn, s http.ConnState) {
		if s == http.StateNew {
			conns.Add(1)
		}
	}
	srv.Start()
	defer srv.Close()
	for i := 0; i < 2; i++ {
		if r := HTTP(context.Background(), spec(srv.URL), testOpts()); !r.Ok {
			t.Fatalf("class %q", r.ErrorClass)
		}
	}
	if n := conns.Load(); n != 2 {
		t.Fatalf("%d connections, want 2", n)
	}
}
