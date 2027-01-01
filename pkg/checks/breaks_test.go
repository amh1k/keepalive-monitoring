package checks

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"slices"
	"testing"
	"time"

	"github.com/amh1k/keepalive-monitoring/pkg/kapb"
)

type connKey struct{}

// breakServer serves app.test over TLS with the given HTTP version. The handler finds its connection
// in the request's context under connKey.
func breakServer(t *testing.T, cert tls.Certificate, h2 bool, h http.HandlerFunc) string {
	t.Helper()
	srv := httptest.NewUnstartedServer(h)
	srv.EnableHTTP2 = h2
	srv.TLS = &tls.Config{Certificates: []tls.Certificate{cert}}
	srv.Config.ConnContext = func(ctx context.Context, c net.Conn) context.Context {
		return context.WithValue(ctx, connKey{}, c)
	}
	srv.StartTLS()
	t.Cleanup(srv.Close)
	return "https://app.test:" + port(t, srv.URL) + "/"
}

// TestBreaksOfTheFollowPage runs the real check against each fault that the page "How a check works" can show
// (apps/web/src/follow/breaks.ts), so the class, the status and the recorded times on the page are the probe's own.
func TestBreaksOfTheFollowPage(t *testing.T) {
	raw, err := os.ReadFile("testdata/breaks.json")
	if err != nil {
		t.Fatal(err)
	}
	var breaks []struct {
		ID         string   `json:"id"`
		ErrorClass string   `json:"errorClass"`
		StatusCode *int32   `json:"statusCode"`
		Recorded   []string `json:"recorded"`
	}
	if err := json.Unmarshal(raw, &breaks); err != nil {
		t.Fatal(err)
	}

	ca := newCA(t)
	valid := ca.leaf(t, "app.test", time.Now().Add(24*time.Hour))
	expired := ca.leaf(t, "app.test", time.Now().Add(-time.Hour))
	hang := func(w http.ResponseWriter, r *http.Request) { <-r.Context().Done() }
	// The first part of a longer body, already on its way when the handler goes on.
	part := func(w http.ResponseWriter) {
		w.Header().Set("Content-Length", "1000")
		fmt.Fprint(w, "the first part")
		w.(http.Flusher).Flush()
	}

	type setup func(t *testing.T, h2 bool, o *Options) (url string)
	serve := func(cert tls.Certificate, h http.HandlerFunc) setup {
		return func(t *testing.T, h2 bool, _ *Options) string { return breakServer(t, cert, h2, h) }
	}
	setups := map[string]setup{
		"wrong-name": func(_ *testing.T, _ bool, o *Options) string {
			o.Lookup = func(_ context.Context, host string) ([]netip.Addr, error) {
				return nil, &net.DNSError{Err: "no such host", Name: host, IsNotFound: true}
			}
			return "https://app.test/"
		},
		"closed-port": func(t *testing.T, _ bool, _ *Options) string {
			l, err := net.Listen("tcp", "127.0.0.1:0")
			if err != nil {
				t.Fatal(err)
			}
			defer l.Close()
			return "https://app.test:" + port(t, l.Addr().String()) + "/"
		},
		"silent-port": func(_ *testing.T, _ bool, o *Options) string {
			o.Dial = hangingDial
			return "https://app.test/"
		},
		"expired-cert": serve(expired, func(http.ResponseWriter, *http.Request) { t.Error("expired-cert: a request was sent") }),
		"slow-answer":  serve(valid, hang),
		"status-500": serve(valid, func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusInternalServerError)
			fmt.Fprint(w, "broken")
		}),
		"cut-body": serve(valid, func(w http.ResponseWriter, r *http.Request) { part(w); hang(w, r) }),
		"closed-body": serve(valid, func(w http.ResponseWriter, r *http.Request) {
			part(w)
			time.Sleep(50 * time.Millisecond) // the client reads the headers first
			r.Context().Value(connKey{}).(net.Conn).Close()
		}),
	}
	if len(breaks) != len(setups) {
		t.Errorf("breaks.json has %d cases, this test %d", len(breaks), len(setups))
	}

	for _, b := range breaks {
		for _, h2 := range []bool{false, true} {
			name := b.ID + "/http1"
			if h2 {
				name = b.ID + "/http2"
			}
			t.Run(name, func(t *testing.T) {
				set, ok := setups[b.ID]
				if !ok {
					t.Fatalf("no server for %q", b.ID)
				}
				t.Parallel()
				o := testOpts()
				o.RootCAs = ca.pool
				s := spec(set(t, h2, &o))
				s.TimeoutMs = 400
				r := HTTP(context.Background(), s, o)
				if r.Ok || r.ErrorClass != b.ErrorClass {
					t.Errorf("ok=%v class=%q, want %q (detail %q)", r.Ok, r.ErrorClass, b.ErrorClass, r.ErrorDetail)
				}
				var status int32 // 0 = none
				if b.StatusCode != nil {
					status = *b.StatusCode
				}
				if r.StatusCode != status {
					t.Errorf("status %d, want %d", r.StatusCode, status)
				}
				assertRecorded(t, r.Timings, b.Recorded)
			})
		}
	}
}

// assertRecorded checks that exactly the named times are set.
func assertRecorded(t *testing.T, tm *kapb.Timings, want []string) {
	t.Helper()
	got := map[string]*int32{"dns": tm.DnsMs, "tcp": tm.ConnectMs, "tls": tm.TlsMs, "request": tm.TtfbMs}
	for step, p := range got {
		if (p != nil) != slices.Contains(want, step) {
			t.Errorf("time of %q recorded: %v, want %v", step, p != nil, !(p != nil))
		}
	}
	assertSet(t, "total_ms", tm.TotalMs)
}
