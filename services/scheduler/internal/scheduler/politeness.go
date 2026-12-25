package scheduler

import (
	"net"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"google.golang.org/protobuf/proto"

	"github.com/amh1k/keepalive-monitoring/pkg/kapb"
)

// hostIdle is how long a host's bucket is kept without a request. A full bucket refills in at most
// burst seconds, so after this long a forgotten bucket and a new one behave the same.
const hostIdle = 10 * time.Minute

// HostOf is the lowercased host of a URL or host:port, without port or trailing dot; "" if
// unparsable. An IP address is returned in its short form, so every way to write it is one host.
func HostOf(target string) string {
	host := ""
	if u, err := url.Parse(target); err == nil && u.Host != "" {
		host = u.Hostname()
	} else if h, port, err := net.SplitHostPort(target); err == nil {
		if _, err := strconv.ParseUint(port, 10, 16); err == nil {
			host = h
		}
	}
	host = strings.TrimSuffix(strings.ToLower(host), ".")
	if ip, err := netip.ParseAddr(host); err == nil {
		return ip.Unmap().String()
	}
	return host
}

type bucket struct {
	tokens float64
	last   time.Time
}

// HostLimiter is a token bucket per (region, host) (D31). It is safe for concurrent use.
type HostLimiter struct {
	mu        sync.Mutex
	rate      float64
	burst     float64
	buckets   map[[2]string]*bucket
	lastSweep time.Time
	exempt    map[string]bool
}

// NewHostLimiter allows perSecond requests per (region, host) on average, with bursts of burst.
// Exempt hosts (our own demo targets, D61) are always allowed.
func NewHostLimiter(perSecond float64, burst int, exempt ...string) *HostLimiter {
	l := &HostLimiter{rate: perSecond, burst: float64(max(burst, 1)), buckets: map[[2]string]*bucket{}, exempt: map[string]bool{}}
	for _, h := range exempt {
		if h = strings.TrimSuffix(strings.ToLower(strings.TrimSpace(h)), "."); h != "" {
			l.exempt[h] = true
		}
	}
	return l
}

// Allow takes one token from (region, host)'s bucket if it has one. Buckets idle for 10 minutes are
// dropped.
func (l *HostLimiter) Allow(region, host string, now time.Time) bool {
	if l.exempt[host] {
		return true
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.lastSweep.IsZero() {
		l.lastSweep = now
	}
	if now.Sub(l.lastSweep) >= time.Minute {
		for k, b := range l.buckets {
			if now.Sub(b.last) >= hostIdle {
				delete(l.buckets, k)
			}
		}
		l.lastSweep = now
	}
	k := [2]string{region, host}
	b, ok := l.buckets[k]
	if !ok {
		b = &bucket{tokens: l.burst, last: now}
		l.buckets[k] = b
	} else if el := now.Sub(b.last); el > 0 {
		b.tokens = min(l.burst, b.tokens+el.Seconds()*l.rate)
		b.last = now
	}
	if b.tokens < 1 {
		return false
	}
	b.tokens--
	return true
}

// dedupe groups one region's checks by proto.MarshalOptions{Deterministic: true} bytes of the spec.
// unique[i] stands for rounds members[i]; first-occurrence order is kept.
func dedupe(checks []*kapb.CheckRequest, rounds []*Round) (unique []*kapb.CheckRequest, members [][]*Round) {
	opts := proto.MarshalOptions{Deterministic: true}
	seen := make(map[string]int, len(checks))
	for i, c := range checks {
		b, err := opts.Marshal(c.GetSpec())
		if err == nil {
			if j, ok := seen[string(b)]; ok {
				members[j] = append(members[j], rounds[i])
				continue
			}
			seen[string(b)] = len(unique)
		}
		unique = append(unique, c)
		members = append(members, []*Round{rounds[i]})
	}
	return unique, members
}
