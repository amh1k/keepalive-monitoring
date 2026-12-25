package chaos

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/amh1k/keepalive-monitoring/pkg/checks"
	"github.com/amh1k/keepalive-monitoring/pkg/kapb"
)

func TestExpiredCertificate(t *testing.T) {
	hosts := []string{"expired.target.example.org", "chaos-target"}
	c, err := ExpiredCertificate(hosts)
	if err != nil {
		t.Fatal(err)
	}
	leaf, err := x509.ParseCertificate(c.Certificate[0])
	if err != nil {
		t.Fatal(err)
	}
	if !leaf.NotAfter.Equal(time.Date(2020, 1, 2, 0, 0, 0, 0, time.UTC)) {
		t.Fatalf("NotAfter %v", leaf.NotAfter)
	}
	if !slices.Equal(leaf.DNSNames, hosts) {
		t.Fatalf("SANs %v", leaf.DNSNames)
	}
	if c.PrivateKey == nil {
		t.Fatal("no private key")
	}
}

// The plan puts this case in pkg/checks/http_test.go, but Go's internal-package rule stops
// pkg/checks from importing this package; the test lives here and drives checks.HTTP instead.
func TestExpiredSelfSignedIsTLSExpired(t *testing.T) {
	cert, err := ExpiredCertificate([]string{"app.test"})
	if err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.Write([]byte("ok")) }))
	srv.TLS = &tls.Config{Certificates: []tls.Certificate{cert}}
	srv.StartTLS()
	t.Cleanup(srv.Close)
	port := srv.URL[strings.LastIndex(srv.URL, ":")+1:]

	opts := checks.Options{
		Guard: checks.NewGuard([]netip.Prefix{netip.MustParsePrefix("127.0.0.0/8")}),
		Lookup: func(context.Context, string) ([]netip.Addr, error) {
			return []netip.Addr{netip.MustParseAddr("127.0.0.1")}, nil
		},
		UserAgent: "KeepaliveBot/2 (+https://test)",
		Region:    "fra",
	} // RootCAs nil: the system roots, as in production
	r := checks.HTTP(context.Background(), &kapb.CheckSpec{
		Type: kapb.CheckSpec_TYPE_HTTP, Target: "https://app.test:" + port + "/", Method: "GET", TimeoutMs: 2000,
	}, opts)
	if r.Ok || r.ErrorClass != checks.TLSExpired {
		t.Fatalf("class %q (%q), want %s", r.ErrorClass, r.ErrorDetail, checks.TLSExpired)
	}
}
