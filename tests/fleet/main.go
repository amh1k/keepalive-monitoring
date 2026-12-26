// Command fleet is a dev-only server that pretends to be many hosts (h0001.fleet, h0002.fleet, ...) for
// the chaos and load tests. The Host header picks the host, so the names only have to resolve to it.
// Checks arrive on FLEET_ADDR (:8080); the control API is on FLEET_CONTROL_ADDR (:4799):
//
//	POST   /mode?hosts=h0001,h0002&mode=down  up, down (503) or slow:<ms>; hosts=* is every host. Answers {"at": when it took effect}
//	GET    /mode                              the hosts that aren't up
//	GET    /log?after=<seq>                   recorded checks after that number, oldest first
//	DELETE /log                               forget them
//	GET    /time                              this container's clock
//
// The answer to a check depends on the host's mode when the request arrived. FLEET_LATENCY delays every
// answer (fixed:<ms>, uniform:<from>:<to> or lognormal:<median ms>:<sigma>); the n-th check of a host waits
// equally long in every run with the same FLEET_SEED.
package main

import (
	"encoding/json"
	"fmt"
	"hash/fnv"
	"log"
	"math"
	"math/rand/v2"
	"net"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	maxLatency = 5 * time.Second
	maxLog     = 2_000_000 // about 11 hours of 1,000 monitors at 60 s in three regions
)

// Check is one recorded request. Status stays 0 until it is answered, and for a caller that gave up.
type Check struct {
	Seq       int       `json:"seq"`
	At        time.Time `json:"at"`
	Host      string    `json:"host"`
	Region    string    `json:"region"`
	Mode      string    `json:"mode"`
	LatencyMs int64     `json:"latencyMs"`
	Status    int       `json:"status"`
}

// Latency is a distribution of answer times.
type Latency struct {
	kind string
	a, b float64
}

// ParseLatency reads "fixed:50", "uniform:20:200" or "lognormal:80:0.5".
func ParseLatency(s string) (Latency, error) {
	kind, rest, _ := strings.Cut(s, ":")
	var nums []float64
	for _, p := range strings.Split(rest, ":") {
		n, err := strconv.ParseFloat(p, 64)
		if err != nil || !(n >= 0) || math.IsInf(n, 0) {
			return Latency{}, fmt.Errorf("latency %q: %q is not a number of 0 or more", s, p)
		}
		nums = append(nums, n)
	}
	want := map[string]int{"fixed": 1, "uniform": 2, "lognormal": 2}[kind]
	if want == 0 || len(nums) != want {
		return Latency{}, fmt.Errorf("latency %q: want fixed:<ms>, uniform:<from>:<to> or lognormal:<median>:<sigma>", s)
	}
	l := Latency{kind: kind, a: nums[0]}
	if want == 2 {
		l.b = nums[1]
	}
	return l, nil
}

// Sample is the latency of the n-th check of a host.
func (l Latency) Sample(seed uint64, host string, n int) time.Duration {
	h := fnv.New64a()
	_, _ = h.Write([]byte(host))
	r := rand.New(rand.NewPCG(seed^h.Sum64(), uint64(n)))
	ms := l.a
	switch l.kind {
	case "uniform":
		ms = l.a + r.Float64()*(l.b-l.a)
	case "lognormal":
		ms = l.a * math.Exp(l.b*r.NormFloat64())
	}
	return min(time.Duration(ms*float64(time.Millisecond)), maxLatency)
}

// parseMode checks a mode and returns its status and extra delay.
func parseMode(mode string) (status int, delay time.Duration, err error) {
	switch {
	case mode == "" || mode == "up":
		return http.StatusOK, 0, nil
	case mode == "down":
		return http.StatusServiceUnavailable, 0, nil
	case strings.HasPrefix(mode, "slow:"):
		ms, err := strconv.Atoi(mode[len("slow:"):])
		if err == nil && ms >= 0 && ms <= 60_000 {
			return http.StatusOK, time.Duration(ms) * time.Millisecond, nil
		}
	}
	return 0, 0, fmt.Errorf("mode %q: want up, down or slow:<ms>, at most 60000", mode)
}

type fleet struct {
	latency Latency
	seed    uint64

	mu     sync.Mutex
	all    string            // the mode of hosts not in modes
	modes  map[string]string // host → mode
	counts map[string]int    // host → checks so far
	log    []*Check
	seq    int
	lost   int // checks not recorded because the log was full
}

func newFleet(l Latency, seed uint64) *fleet {
	return &fleet{latency: l, seed: seed, all: "up", modes: map[string]string{}, counts: map[string]int{}}
}

// hostName is the name without port and ".fleet".
func hostName(hostport string) string {
	if h, _, err := net.SplitHostPort(hostport); err == nil {
		hostport = h
	}
	return strings.TrimSuffix(strings.ToLower(hostport), ".fleet")
}

// ServeHTTP answers a check. It is recorded on arrival, before any delay.
func (f *fleet) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	host := hostName(r.Host)
	f.mu.Lock()
	at := time.Now().UTC()
	mode, ok := f.modes[host]
	if !ok {
		mode = f.all
	}
	status, delay, _ := parseMode(mode)
	n := f.counts[host]
	f.counts[host]++
	delay += f.latency.Sample(f.seed, host, n)
	f.seq++
	c := &Check{Seq: f.seq, At: at, Host: host, Region: r.Header.Get("X-Keepalive-Region"), Mode: mode, LatencyMs: delay.Milliseconds()}
	if len(f.log) < maxLog {
		f.log = append(f.log, c)
	} else {
		f.lost++
	}
	f.mu.Unlock()

	t := time.NewTimer(delay)
	defer t.Stop()
	select {
	case <-t.C:
	case <-r.Context().Done():
		return
	}
	f.mu.Lock()
	c.Status = status
	f.mu.Unlock()
	w.Header().Set("Content-Type", "text/plain")
	w.WriteHeader(status)
	_, _ = fmt.Fprintf(w, "%s %s\n", host, mode)
}

func (f *fleet) control() http.Handler {
	reply := func(w http.ResponseWriter, v any) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(v)
	}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) { reply(w, map[string]bool{"ok": true}) })
	mux.HandleFunc("GET /time", func(w http.ResponseWriter, _ *http.Request) { reply(w, map[string]time.Time{"now": time.Now().UTC()}) })
	mux.HandleFunc("POST /mode", func(w http.ResponseWriter, r *http.Request) {
		hosts, mode := r.URL.Query().Get("hosts"), r.URL.Query().Get("mode")
		if _, _, err := parseMode(mode); err != nil || hosts == "" || mode == "" {
			http.Error(w, "want hosts=<h0001,...|*> and mode=<up|down|slow:ms>", http.StatusBadRequest)
			return
		}
		f.mu.Lock()
		at := time.Now().UTC()
		if hosts == "*" {
			f.all, f.modes = mode, map[string]string{}
		} else {
			for _, h := range strings.Split(hosts, ",") {
				f.modes[hostName(h)] = mode
			}
		}
		f.mu.Unlock()
		reply(w, map[string]time.Time{"at": at})
	})
	mux.HandleFunc("GET /mode", func(w http.ResponseWriter, _ *http.Request) {
		f.mu.Lock()
		out := map[string]string{}
		if f.all != "up" {
			out["*"] = f.all
		}
		for h, m := range f.modes {
			if m != f.all {
				out[h] = m
			}
		}
		f.mu.Unlock()
		reply(w, out)
	})
	mux.HandleFunc("GET /log", func(w http.ResponseWriter, r *http.Request) {
		after, _ := strconv.Atoi(r.URL.Query().Get("after"))
		f.mu.Lock()
		out := []Check{}
		for _, c := range f.log {
			if c.Seq > after {
				out = append(out, *c)
			}
		}
		lost := f.lost
		f.mu.Unlock()
		reply(w, map[string]any{"checks": out, "lost": lost})
	})
	mux.HandleFunc("DELETE /log", func(w http.ResponseWriter, _ *http.Request) {
		f.mu.Lock()
		f.log, f.lost = nil, 0
		f.mu.Unlock()
		w.WriteHeader(http.StatusNoContent)
	})
	return mux
}

func env(name, def string) string {
	if v := os.Getenv(name); v != "" {
		return v
	}
	return def
}

func main() {
	latency, err := ParseLatency(env("FLEET_LATENCY", "lognormal:80:0.5"))
	if err != nil {
		log.Fatal(err)
	}
	seed, err := strconv.ParseUint(env("FLEET_SEED", "1"), 10, 64)
	if err != nil {
		log.Fatalf("FLEET_SEED: %v", err)
	}
	f := newFleet(latency, seed)
	serve := func(addr string, h http.Handler) {
		srv := &http.Server{Addr: addr, Handler: h, ReadHeaderTimeout: 5 * time.Second}
		log.Fatal(srv.ListenAndServe())
	}
	log.Printf("fleet: latency %s, seed %d", env("FLEET_LATENCY", "lognormal:80:0.5"), seed)
	go serve(env("FLEET_CONTROL_ADDR", ":4799"), f.control())
	serve(env("FLEET_ADDR", ":8080"), f)
}
