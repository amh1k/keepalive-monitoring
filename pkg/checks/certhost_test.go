package checks

import (
	"context"
	"net/http"
	"strings"
	"testing"
	"time"
)

func TestCertHost(t *testing.T) {
	for _, c := range [][3]string{
		{"WWW.Example.com.", "", "www.example.com"},
		{"example.com", "443", "example.com"},
		{"example.com", "8443", "example.com:8443"},
		{"my_app.example.com", "", "my_app.example.com"},
		{"192.0.2.10", "8443", "192.0.2.10:8443"},
		{"2001:DB8:0::1", "", "2001:db8::1"},
		{"2001:db8::1", "8443", "[2001:db8::1]:8443"},
		{"fe80::1%eth0", "", ""},
		{"münchen.de", "", ""},
		{"example.com", "0", ""},
		{"example.com", "65536", ""},
		{"-a.example.com", "", ""},
		{"a..example.com", "", ""},
		{"", "", ""},
	} {
		got := CertHost(c[0], c[1])
		if got != c[2] {
			t.Errorf("CertHost(%q, %q) = %q, want %q", c[0], c[1], got, c[2])
		}
		if got != "" && ParseCertHost(got) != got {
			t.Errorf("%q doesn't survive ParseCertHost: %q", got, ParseCertHost(got))
		}
	}
	for _, s := range []string{"<script>", "example.com\n", "a b", "user@example.com", "example.com/path", "example.com?q=1",
		"example.com:", "example.com:x", strings.Repeat("a", 300), strings.Repeat("a.", 150) + "com", strings.Repeat("a", 64) + ".com"} {
		if got := ParseCertHost(s); got != "" {
			t.Errorf("ParseCertHost(%q) = %q", s, got)
		}
	}
}

func TestHTTPNamesTheHostOfTheCertificate(t *testing.T) {
	ca := newCA(t)
	expiry := time.Now().Add(24 * time.Hour)
	intl := tlsServer(t, ca.leaf(t, "xn--mnchen-3ya.test", expiry), http.HandlerFunc(okHandler))
	last := tlsServer(t, ca.leaf(t, "www.shop.test", expiry.Add(-time.Hour)), http.HandlerFunc(okHandler))
	lastHost := "www.shop.test:" + port(t, last.URL)
	first := tlsServer(t, ca.leaf(t, "shop.test", expiry), http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		to := "https://user:pw@WWW.shop.test:" + port(t, last.URL) + "/path?token=secret"
		if r.URL.Path == "/intl" {
			to = "https://münchen.test:" + port(t, intl.URL) + "/"
		}
		w.Header().Set("Location", to)
		w.WriteHeader(http.StatusFound)
	}))
	firstHost := "shop.test:" + port(t, first.URL)
	opts := testOpts()
	opts.RootCAs = ca.pool

	for _, c := range []struct {
		path   string
		follow bool
		want   string
	}{
		{"/", false, firstHost},
		{"/", true, lastHost},
		{"/intl", true, "xn--mnchen-3ya.test:" + port(t, intl.URL)},
	} {
		s := spec("https://" + firstHost + c.path)
		s.FollowRedirects = c.follow
		r := HTTP(context.Background(), s, opts)
		if !r.Ok || r.TlsHost != c.want {
			t.Errorf("%s follow %v: host %q, want %q (%s %s)", c.path, c.follow, r.TlsHost, c.want, r.ErrorClass, r.ErrorDetail)
		}
		if c.want == lastHost && r.GetTlsNotAfterMs() != expiry.Add(-time.Hour).Truncate(time.Second).UnixMilli() {
			t.Error("the host and the dates are of different certificates")
		}
	}
}
