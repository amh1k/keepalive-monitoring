package checks

import (
	"context"
	"errors"
	"io"
	"net"
	"net/netip"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/amh1k/keepalive-monitoring/pkg/kapb"
)

func tcpSpec(target string) *kapb.CheckSpec {
	return &kapb.CheckSpec{Type: kapb.CheckSpec_TYPE_TCP, Target: target, TimeoutMs: 2000}
}

func listen(t *testing.T, addr string) net.Listener {
	t.Helper()
	l, err := net.Listen("tcp", addr)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { l.Close() })
	return l
}

func hangingDial(ctx context.Context, _, _ string) (net.Conn, error) {
	<-ctx.Done()
	return nil, ctx.Err()
}

func TestTCPOpenClosedTimeout(t *testing.T) {
	open := listen(t, "127.0.0.1:0")
	closed := listen(t, "127.0.0.1:0")
	closed.Close()

	cases := []struct {
		name, target string
		mod          func(*kapb.CheckSpec, *Options)
		class        string
	}{
		{"open", "db.test:" + port(t, open.Addr().String()), nil, ""},
		{"open by address", open.Addr().String(), nil, ""},
		{"closed", "db.test:" + port(t, closed.Addr().String()), nil, TCPRefused},
		{"timeout", "db.test:5432", func(s *kapb.CheckSpec, o *Options) { s.TimeoutMs = 100; o.Dial = hangingDial }, TCPTimeout},
		{"unknown host", "nope.test:5432", func(_ *kapb.CheckSpec, o *Options) {
			o.Lookup = func(context.Context, string) ([]netip.Addr, error) {
				return nil, &net.DNSError{Err: "no such host", Name: "nope.test", IsNotFound: true}
			}
		}, DNSNXDomain},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			s, o := tcpSpec(c.target), testOpts()
			if c.mod != nil {
				c.mod(s, &o)
			}
			r := TCP(context.Background(), s, o)
			if r.Ok != (c.class == "") || r.ErrorClass != c.class {
				t.Fatalf("ok=%v class=%q want %q (detail %q)", r.Ok, r.ErrorClass, c.class, r.ErrorDetail)
			}
			tm := r.Timings
			assertSet(t, "dns_ms", tm.DnsMs)
			assertSet(t, "total_ms", tm.TotalMs)
			if tm.TlsMs != nil || tm.TtfbMs != nil || (tm.ConnectMs != nil) != r.Ok {
				t.Errorf("timings %v", tm)
			}
			if r.Ok && (r.ResolvedIp != "127.0.0.1" || *tm.TotalMs < *tm.DnsMs+*tm.ConnectMs) {
				t.Errorf("resolved_ip %q timings %v", r.ResolvedIp, tm)
			}
			if r.TlsNotAfterMs != nil || r.TlsNotBeforeMs != nil || r.StatusCode != 0 {
				t.Errorf("fields of other types set: %v", r)
			}
		})
	}
}

func TestTCPIPv6Target(t *testing.T) {
	l, err := net.Listen("tcp", "[::1]:0")
	if err != nil {
		t.Skip("no IPv6 loopback")
	}
	defer l.Close()
	if r := TCP(context.Background(), tcpSpec(l.Addr().String()), testOpts()); !r.Ok || r.ResolvedIp != "::1" {
		t.Fatalf("class=%q detail=%q ip=%q", r.ErrorClass, r.ErrorDetail, r.ResolvedIp)
	}
}

// Both types run with the real guard here, so nothing may be dialled.
func TestTCPRefusesPrivateAddresses(t *testing.T) {
	names := map[string][]string{
		"private.test": {"10.0.0.1"},
		"mixed.test":   {"8.8.8.8", "192.168.1.1"},
		"mixed6.test":  {"8.8.8.8", "::ffff:169.254.169.254"},
	}
	var dials atomic.Int32
	opts := Options{
		Lookup: func(_ context.Context, host string) ([]netip.Addr, error) {
			var ips []netip.Addr
			for _, s := range names[host] {
				ips = append(ips, netip.MustParseAddr(s))
			}
			return ips, nil
		},
		Dial: func(context.Context, string, string) (net.Conn, error) {
			dials.Add(1)
			return nil, errors.New("dialled")
		},
	}
	for _, host := range []string{
		"127.0.0.1", "10.0.0.1", "172.16.0.1", "192.168.0.1", "169.254.1.1", "169.254.169.254", "0.0.0.0",
		"[::1]", "[::]", "[fe80::1]", "[fe80::1%eth0]", "[fd00:ec2::254]",
		"[::ffff:127.0.0.1]", "[::ffff:10.0.0.1]", "[::ffff:169.254.169.254]", "[::ffff:7f00:1]",
		"private.test", "mixed.test", "mixed6.test",
	} {
		for name, check := range map[string]func(context.Context, *kapb.CheckSpec, Options) *kapb.CheckResult{"TCP": TCP, "TLS": TLS} {
			r := check(context.Background(), tcpSpec(host+":443"), opts)
			if r.Ok || r.ErrorClass != BlockedUnsafeTarget || r.Timings.ConnectMs != nil {
				t.Errorf("%s %s: ok=%v class=%q detail=%q", name, host, r.Ok, r.ErrorClass, r.ErrorDetail)
			}
		}
	}
	if n := dials.Load(); n != 0 {
		t.Fatalf("%d connections attempted", n)
	}
}

// The dialer must get the address that was checked, and the name must be resolved only once.
func TestDialsTheCheckedAddress(t *testing.T) {
	for name, check := range map[string]func(context.Context, *kapb.CheckSpec, Options) *kapb.CheckResult{"TCP": TCP, "TLS": TLS} {
		var lookups int
		var dialled []string
		opts := Options{
			Lookup: func(context.Context, string) ([]netip.Addr, error) {
				lookups++
				if lookups > 1 {
					return []netip.Addr{netip.MustParseAddr("127.0.0.1")}, nil
				}
				return []netip.Addr{netip.MustParseAddr("8.8.8.8")}, nil
			},
			Dial: func(_ context.Context, _, addr string) (net.Conn, error) {
				dialled = append(dialled, addr)
				return nil, errors.New("stop")
			},
		}
		check(context.Background(), tcpSpec("rebind.test:5432"), opts)
		if lookups != 1 || len(dialled) != 1 || dialled[0] != "8.8.8.8:5432" {
			t.Errorf("%s: %d lookups, dialled %v", name, lookups, dialled)
		}
	}
}

func TestTCPSendsNothing(t *testing.T) {
	l := listen(t, "127.0.0.1:0")
	type read struct {
		n   int
		err error
	}
	got := make(chan read, 1)
	go func() {
		c, err := l.Accept()
		if err != nil {
			got <- read{0, err}
			return
		}
		defer c.Close()
		c.SetReadDeadline(time.Now().Add(5 * time.Second))
		n, err := c.Read(make([]byte, 16))
		got <- read{n, err}
	}()
	if r := TCP(context.Background(), tcpSpec(l.Addr().String()), testOpts()); !r.Ok {
		t.Fatalf("class=%q detail=%q", r.ErrorClass, r.ErrorDetail)
	}
	if g := <-got; g.n != 0 || g.err != io.EOF {
		t.Fatalf("listener read %d bytes, err %v; want 0 and EOF", g.n, g.err)
	}
}

// noIO fails the test when a check reads from or writes to the connection.
type noIO struct {
	net.Conn
	t      *testing.T
	closed atomic.Bool
}

func (c *noIO) Read([]byte) (int, error)  { c.t.Error("read"); return 0, io.EOF }
func (c *noIO) Write([]byte) (int, error) { c.t.Error("write"); return 0, io.EOF }
func (c *noIO) Close() error              { c.closed.Store(true); return nil }

func TestTCPNeverReadsAndCloses(t *testing.T) {
	c := &noIO{t: t}
	opts := testOpts()
	opts.Dial = func(context.Context, string, string) (net.Conn, error) { return c, nil }
	if r := TCP(context.Background(), tcpSpec("db.test:22"), opts); !r.Ok || !c.closed.Load() {
		t.Fatalf("ok=%v closed=%v", r.Ok, c.closed.Load())
	}
}

func TestBadTargets(t *testing.T) {
	opts := testOpts()
	opts.Dial = func(context.Context, string, string) (net.Conn, error) {
		t.Error("dialled")
		return nil, errors.New("dialled")
	}
	bad := func(name string, r *kapb.CheckResult, detail string) {
		t.Helper()
		if r.Ok || r.ErrorClass != UnknownError || !strings.Contains(r.ErrorDetail, detail) {
			t.Errorf("%s: ok=%v class=%q detail=%q", name, r.Ok, r.ErrorClass, r.ErrorDetail)
		}
		if r.Timings.GetTotalMs() > 1000 || r.Timings.DnsMs != nil {
			t.Errorf("%s: timings %v", name, r.Timings)
		}
	}
	bad("nil TCP", TCP(context.Background(), nil, opts), "empty")
	bad("nil TLS", TLS(context.Background(), nil, opts), "empty")
	bad("TCP no port", TCP(context.Background(), tcpSpec("db.test"), opts), "no port")
	bad("TCP IPv6 no port", TCP(context.Background(), tcpSpec("[::1]"), opts), "no port")
	for target, detail := range map[string]string{
		"": "empty", ":443": "no host", ".:443": "no host", "db.test:": "1 to 65535", "db.test:0": "1 to 65535",
		"db.test:65536": "1 to 65535", "db.test:-1": "1 to 65535", "db.test:https": "1 to 65535",
		"::1": "host:port", "[::1": "host:port", "https://db.test": "1 to 65535",
	} {
		bad("TCP "+target, TCP(context.Background(), tcpSpec(target), opts), detail)
		bad("TLS "+target, TLS(context.Background(), tcpSpec(target), opts), detail)
	}
}
