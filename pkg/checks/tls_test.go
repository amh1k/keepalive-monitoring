package checks

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"io"
	"math/big"
	"net"
	"net/http"
	"testing"
	"time"

	"github.com/amh1k/keepalive-monitoring/pkg/kapb"
)

func tlsSpec(target string) *kapb.CheckSpec {
	return &kapb.CheckSpec{Type: kapb.CheckSpec_TYPE_TLS, Target: target, TimeoutMs: 2000}
}

// handshakeServer completes handshakes with cfg and sends each client's SNI and
// the bytes it sent afterwards.
func handshakeServer(t *testing.T, cfg *tls.Config) (addr string, sni chan string, sent chan int) {
	t.Helper()
	sni, sent = make(chan string, 4), make(chan int, 4)
	cfg = cfg.Clone()
	cfg.GetConfigForClient = func(h *tls.ClientHelloInfo) (*tls.Config, error) {
		sni <- h.ServerName
		return nil, nil
	}
	l := listen(t, "127.0.0.1:0")
	go func() {
		for {
			c, err := l.Accept()
			if err != nil {
				return
			}
			c.SetDeadline(time.Now().Add(5 * time.Second))
			b, _ := io.ReadAll(tls.Server(c, cfg))
			c.Close()
			sent <- len(b)
		}
	}()
	return l.Addr().String(), sni, sent
}

func TestTLSReturnsDates(t *testing.T) {
	ca := newCA(t)
	// Expires within the warning window, which is still ok.
	leaf := ca.leaf(t, "mail.test", time.Now().Add(12*time.Hour))
	cert, err := x509.ParseCertificate(leaf.Certificate[0])
	if err != nil {
		t.Fatal(err)
	}
	addr, sni, sent := handshakeServer(t, &tls.Config{Certificates: []tls.Certificate{leaf}})
	opts := testOpts()
	opts.RootCAs = ca.pool
	for _, host := range []string{"mail.test", "mail.test."} {
		r := TLS(context.Background(), tlsSpec(host+":"+port(t, addr)), opts)
		if !r.Ok || r.ErrorClass != "" {
			t.Fatalf("%s: class=%q detail=%q", host, r.ErrorClass, r.ErrorDetail)
		}
		if r.GetTlsNotAfterMs() != cert.NotAfter.UnixMilli() || r.GetTlsNotBeforeMs() != cert.NotBefore.UnixMilli() || r.TlsIssuer != "Keepalive Test CA" {
			t.Errorf("certificate fields: %v", r)
		}
		tm := r.Timings
		assertSet(t, "dns_ms", tm.DnsMs)
		assertSet(t, "connect_ms", tm.ConnectMs)
		assertSet(t, "tls_ms", tm.TlsMs)
		assertSet(t, "total_ms", tm.TotalMs)
		if tm.TtfbMs != nil {
			t.Error("ttfb_ms set")
		}
		if tm.GetTotalMs() < tm.GetDnsMs()+tm.GetConnectMs()+tm.GetTlsMs() {
			t.Errorf("total is less than its phases: %v", tm)
		}
		if s := <-sni; s != "mail.test" {
			t.Errorf("SNI %q", s)
		}
		if n := <-sent; n != 0 {
			t.Errorf("%d bytes of application data", n)
		}
	}
}

func TestTLSDefaultsToPort443(t *testing.T) {
	for target, want := range map[string]string{"mail.test": "127.0.0.1:443", "[::1]": "[::1]:443", "mail.test:993": "127.0.0.1:993"} {
		var got string
		opts := testOpts()
		opts.Dial = func(_ context.Context, _, addr string) (net.Conn, error) {
			got = addr
			return nil, io.EOF
		}
		TLS(context.Background(), tlsSpec(target), opts)
		if got != want {
			t.Errorf("%s: dialled %q, want %q", target, got, want)
		}
	}
}

// Every case runs as HTTPS too, so the classes can't drift apart.
func TestTLSCertificateErrors(t *testing.T) {
	ca := newCA(t)
	day := 24 * time.Hour
	server := func(name string, notAfter time.Time) string {
		return port(t, tlsServer(t, ca.leaf(t, name, notAfter), http.HandlerFunc(okHandler)).URL)
	}
	raw := func(serve func(net.Conn)) string {
		l := listen(t, "127.0.0.1:0")
		go func() {
			for {
				c, err := l.Accept()
				if err != nil {
					return
				}
				go func() { defer c.Close(); serve(c) }()
			}
		}()
		return port(t, l.Addr().String())
	}
	oldTLS := func() string {
		l := listen(t, "127.0.0.1:0")
		cfg := &tls.Config{Certificates: []tls.Certificate{ca.leaf(t, "app.test", time.Now().Add(day))}, MinVersion: tls.VersionTLS10, MaxVersion: tls.VersionTLS11}
		go func() {
			for {
				c, err := l.Accept()
				if err != nil {
					return
				}
				tls.Server(c, cfg).Handshake()
				c.Close()
			}
		}()
		return port(t, l.Addr().String())
	}()

	cases := []struct {
		name, port string
		roots      *x509.CertPool
		class      string
		dates      bool
	}{
		{"expired", server("app.test", time.Now().Add(-time.Hour)), ca.pool, TLSExpired, true},
		{"wrong host", server("other.test", time.Now().Add(day)), ca.pool, TLSHostname, true},
		{"untrusted", server("app.test", time.Now().Add(day)), x509.NewCertPool(), TLSUntrusted, true},
		{"not TLS", raw(func(c net.Conn) {
			c.Write([]byte("220 secret banner\r\n"))
			time.Sleep(50 * time.Millisecond)
		}), ca.pool, TLSHandshake, false},
		{"silent server", raw(func(c net.Conn) { io.Copy(io.Discard, c) }), ca.pool, TLSHandshake, false},
		{"TLS 1.1 only", oldTLS, ca.pool, TLSHandshake, false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			t.Parallel()
			opts := testOpts()
			opts.RootCAs = c.roots
			s, hs := tlsSpec("app.test:"+c.port), spec("https://app.test:"+c.port+"/")
			s.TimeoutMs, hs.TimeoutMs = 500, 500
			start := time.Now()
			r := TLS(context.Background(), s, opts)
			if took := time.Since(start); took > 1500*time.Millisecond {
				t.Errorf("took %v with a 500 ms timeout", took)
			}
			if h := HTTP(context.Background(), hs, opts); h.ErrorClass != c.class {
				t.Errorf("HTTP class %q, want %q (detail %q)", h.ErrorClass, c.class, h.ErrorDetail)
			}
			if r.Ok || r.ErrorClass != c.class || r.ErrorDetail == "" {
				t.Fatalf("ok=%v class=%q want %q (detail %q)", r.Ok, r.ErrorClass, c.class, r.ErrorDetail)
			}
			if (r.TlsNotAfterMs != nil) != c.dates || (r.TlsNotBeforeMs != nil) != c.dates || (r.TlsIssuer == "Keepalive Test CA") != c.dates {
				t.Errorf("certificate fields: %v", r)
			}
			if tm := r.Timings; tm.ConnectMs == nil || tm.TlsMs != nil || tm.TtfbMs != nil || tm.TotalMs == nil {
				t.Errorf("timings %v", tm)
			}
		})
	}
}

func TestTLSConnectErrors(t *testing.T) {
	l := listen(t, "127.0.0.1:0")
	l.Close()
	if r := TLS(context.Background(), tlsSpec(l.Addr().String()), testOpts()); r.ErrorClass != TCPRefused {
		t.Errorf("closed port: class %q", r.ErrorClass)
	}
	s, opts := tlsSpec("app.test"), testOpts()
	s.TimeoutMs, opts.Dial = 100, hangingDial
	if r := TLS(context.Background(), s, opts); r.ErrorClass != TCPTimeout {
		t.Errorf("connect hangs: class %q", r.ErrorClass)
	}
}

func TestTLSIPTarget(t *testing.T) {
	ca := newCA(t)
	key, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	der, err := x509.CreateCertificate(rand.Reader, &x509.Certificate{
		SerialNumber: big.NewInt(7),
		Subject:      pkix.Name{CommonName: "127.0.0.1"},
		IPAddresses:  []net.IP{net.IPv4(127, 0, 0, 1)},
		NotBefore:    time.Now().Add(-time.Hour),
		NotAfter:     time.Now().Add(time.Hour),
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}, ca.cert, &key.PublicKey, ca.key)
	if err != nil {
		t.Fatal(err)
	}
	opts := testOpts()
	opts.RootCAs = ca.pool

	addr, sni, _ := handshakeServer(t, &tls.Config{Certificates: []tls.Certificate{{Certificate: [][]byte{der}, PrivateKey: key}}})
	if r := TLS(context.Background(), tlsSpec(addr), opts); !r.Ok {
		t.Errorf("covered address: class=%q detail=%q", r.ErrorClass, r.ErrorDetail)
	}
	if s := <-sni; s != "" {
		t.Errorf("SNI %q for an IP target", s)
	}

	addr, _, _ = handshakeServer(t, &tls.Config{Certificates: []tls.Certificate{ca.leaf(t, "app.test", time.Now().Add(time.Hour))}})
	if r := TLS(context.Background(), tlsSpec(addr), opts); r.ErrorClass != TLSHostname {
		t.Errorf("uncovered address: class=%q detail=%q", r.ErrorClass, r.ErrorDetail)
	}
}

func TestCertificateIssuerIsSanitized(t *testing.T) {
	res := &kapb.CheckResult{}
	setCertificate(res, &x509.Certificate{Issuer: pkix.Name{CommonName: "Bad\xff\x00 CA"}})
	if res.TlsIssuer != "Bad CA" {
		t.Fatalf("issuer %q", res.TlsIssuer)
	}
}
