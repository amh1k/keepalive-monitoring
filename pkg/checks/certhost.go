package checks

import (
	"net"
	"net/netip"
	"regexp"
	"strconv"
	"strings"
)

const maxHostChars = 253

var hostName = regexp.MustCompile(`^[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?(\.[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?)*$`)

// CertHost writes the address that showed a certificate as CheckResult.tls_host has it: the lower case
// host, with its port when that isn't 443. It returns "" for anything that isn't a plain ASCII host name
// or an IP address with a valid port. An empty port means 443.
func CertHost(host, port string) string {
	host = strings.ToLower(strings.TrimSuffix(host, "."))
	if ip, err := netip.ParseAddr(host); err == nil && ip.Zone() == "" {
		host = ip.Unmap().String()
	} else if len(host) > maxHostChars || !hostName.MatchString(host) {
		return ""
	}
	if port == "" {
		return host
	}
	n, err := strconv.ParseUint(port, 10, 16)
	switch {
	case err != nil || n == 0:
		return ""
	case n == 443:
		return host
	}
	return net.JoinHostPort(host, strconv.FormatUint(n, 10))
}

// ParseCertHost returns a received tls_host in the form of CertHost, or "" when it isn't valid.
func ParseCertHost(s string) string {
	if h := CertHost(s, ""); h != "" {
		return h
	}
	host, port, err := net.SplitHostPort(s)
	if err != nil || port == "" {
		return ""
	}
	return CertHost(host, port)
}
