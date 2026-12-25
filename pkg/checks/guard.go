// Package checks runs HTTP, keyword, TCP and TLS checks for the probe, behind a dial-time SSRF guard.
package checks

import (
	"errors"
	"fmt"
	"net/netip"
	"strings"
)

// ErrBlocked is returned when a target address is not public and not in the allow list.
var ErrBlocked = errors.New("checks: target address is not public")

// blockedPrefixes must match apps/api/src/lib/ssrf.ts and testdata/addresses.json.
// IPv4-mapped IPv6 addresses (::ffff:0:0/96) are judged by their embedded IPv4 address.
var blockedPrefixes = func() []netip.Prefix {
	var out []netip.Prefix
	for _, s := range []string{
		"0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16",
		"172.16.0.0/12", "192.0.0.0/24", "192.0.2.0/24", "192.168.0.0/16", "198.18.0.0/15",
		"198.51.100.0/24", "203.0.113.0/24", "224.0.0.0/3",
		"::/96", "64:ff9b::/96", "64:ff9b:1::/48", "100::/64", "2001::/32", "2001:db8::/32",
		"2002::/16", "fc00::/7", "fe80::/10", "ff00::/8",
	} {
		out = append(out, netip.MustParsePrefix(s))
	}
	return out
}()

// IsBlocked reports whether ip is outside the public internet. Invalid addresses are blocked.
func IsBlocked(ip netip.Addr) bool {
	if !ip.IsValid() {
		return true
	}
	ip = ip.WithZone("").Unmap()
	for _, p := range blockedPrefixes {
		if p.Contains(ip) {
			return true
		}
	}
	return false
}

// ParsePrefixes parses a comma-separated list of CIDR prefixes. "" gives nil.
func ParsePrefixes(csv string) ([]netip.Prefix, error) {
	var out []netip.Prefix
	for _, part := range strings.Split(csv, ",") {
		part = strings.TrimSpace(part)
		if part == "" {
			continue
		}
		p, err := netip.ParsePrefix(part)
		if err != nil {
			return nil, fmt.Errorf("checks: bad prefix %q: %w", part, err)
		}
		out = append(out, p.Masked())
	}
	return out, nil
}

// Guard decides which addresses a check may connect to.
type Guard struct {
	allow []netip.Prefix
}

// NewGuard returns a guard that also allows the given (test-only) prefixes.
func NewGuard(allow []netip.Prefix) *Guard {
	return &Guard{allow: append([]netip.Prefix(nil), allow...)}
}

// Check returns nil if ip is public or inside an allow prefix, else ErrBlocked.
func (g *Guard) Check(ip netip.Addr) error {
	if g != nil {
		bare := ip.WithZone("")
		for _, p := range g.allow {
			if p.Contains(bare) || p.Contains(bare.Unmap()) {
				return nil
			}
		}
	}
	if IsBlocked(ip) {
		return ErrBlocked
	}
	return nil
}
