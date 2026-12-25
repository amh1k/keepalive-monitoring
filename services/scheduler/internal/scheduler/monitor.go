// Package scheduler decides when each monitor runs and sends the checks to the probes.
package scheduler

import (
	"encoding/json"
	"fmt"
	"hash/fnv"
	"time"

	"github.com/amh1k/keepalive-monitoring/pkg/kapb"
	"github.com/amh1k/keepalive-monitoring/pkg/secrets"
)

// Monitor is the scheduler's view of one live monitor that a probe checks (DATABASE.md 5.1).
type Monitor struct {
	ID, Type, Target, Method string // Type "HTTP" | "KEYWORD" | "TCP" | "TLS"
	HeadersEnc               []byte
	EncKeyID                 *int16
	Body                     *string
	ExpectStatus             [][2]int32
	Keyword, KeywordMode     *string
	FollowRedirects          bool
	MaxLatencyMs             *int32
	TimeoutMs, IntervalS     int32
	Regions                  []string
	Quorum                   *int16
	ConfigVersion            int32
}

// Interval returns the monitor's check interval.
func (m Monitor) Interval() time.Duration { return time.Duration(m.IntervalS) * time.Second }

// Jitter spreads monitors over their interval: FNV-1a 64 of the id, mod the interval, in whole ms.
func Jitter(monitorID string, interval time.Duration) time.Duration {
	ms := interval.Milliseconds()
	if ms <= 0 {
		return 0
	}
	h := fnv.New64a()
	_, _ = h.Write([]byte(monitorID))
	return time.Duration(h.Sum64()%uint64(ms)) * time.Millisecond
}

// SlotAtOrBefore returns the largest k·interval + jitter ≤ t, counted from the Unix epoch, in ms.
func SlotAtOrBefore(t time.Time, interval, jitter time.Duration) time.Time {
	i, j := interval.Milliseconds(), jitter.Milliseconds()
	if i <= 0 {
		return time.UnixMilli(t.UnixMilli())
	}
	d := t.UnixMilli() - j
	k := d / i
	if d%i < 0 {
		k--
	}
	return time.UnixMilli(k*i + j)
}

// FirstRun returns the slot at or before now if it is less than catchUp old (D8), else the next one.
func FirstRun(now time.Time, m Monitor, catchUp time.Duration) time.Time {
	iv := m.Interval()
	slot := SlotAtOrBefore(now, iv, Jitter(m.ID, iv))
	if now.Sub(slot) < catchUp {
		return slot
	}
	return slot.Add(iv)
}

// Quorum returns m.Quorum, else a majority of the monitor's regions.
func Quorum(m Monitor) int32 {
	if m.Quorum != nil {
		return int32(*m.Quorum)
	}
	return int32(len(m.Regions)/2 + 1)
}

// BuildSpec turns a monitor into the CheckSpec the probe runs, decrypting its headers.
// A TCP or TLS spec has only a type, target and timeout.
func BuildSpec(m Monitor, ring *secrets.KeyRing) (*kapb.CheckSpec, error) {
	switch m.Type {
	case "TCP":
		return &kapb.CheckSpec{Type: kapb.CheckSpec_TYPE_TCP, Target: m.Target, TimeoutMs: m.TimeoutMs}, nil
	case "TLS":
		return &kapb.CheckSpec{Type: kapb.CheckSpec_TYPE_TLS, Target: m.Target, TimeoutMs: m.TimeoutMs}, nil
	}
	spec := &kapb.CheckSpec{
		Type:            kapb.CheckSpec_TYPE_HTTP,
		Target:          m.Target,
		Method:          m.Method,
		TimeoutMs:       m.TimeoutMs,
		FollowRedirects: m.FollowRedirects,
	}
	switch m.Type {
	case "HTTP":
	case "KEYWORD":
		if m.Keyword == nil {
			return nil, fmt.Errorf("monitor %s: KEYWORD without a keyword", m.ID)
		}
		spec.Keyword = *m.Keyword
		spec.KeywordMustBeAbsent = m.KeywordMode != nil && *m.KeywordMode == "NOT_CONTAINS"
	default:
		return nil, fmt.Errorf("monitor %s: unsupported type %q", m.ID, m.Type)
	}
	for _, r := range m.ExpectStatus {
		spec.ExpectStatus = append(spec.ExpectStatus, &kapb.StatusRange{From: r[0], To: r[1]})
	}
	if m.Body != nil {
		spec.Body = []byte(*m.Body)
	}
	if m.MaxLatencyMs != nil {
		spec.MaxLatencyMs = *m.MaxLatencyMs
	}
	if len(m.HeadersEnc) > 0 {
		if m.EncKeyID == nil || ring == nil {
			return nil, fmt.Errorf("monitor %s: encrypted headers without a key", m.ID)
		}
		plain, err := ring.Decrypt(*m.EncKeyID, m.HeadersEnc, secrets.AADMonitorHeaders)
		if err != nil {
			return nil, fmt.Errorf("monitor %s: decrypt headers: %w", m.ID, err)
		}
		var h map[string]string
		if err := json.Unmarshal(plain, &h); err != nil {
			return nil, fmt.Errorf("monitor %s: headers are not a JSON object of strings", m.ID)
		}
		spec.Headers = h
	}
	return spec, nil
}
