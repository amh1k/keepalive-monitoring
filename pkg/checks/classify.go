package checks

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"io"
	"net"
	"syscall"
)

// Error classes (spec 4.3) used by HTTP, TCP and TLS checks, plus UnknownError.
const (
	DNSNXDomain          = "DNS_NXDOMAIN"
	DNSServFail          = "DNS_SERVFAIL"
	DNSTimeout           = "DNS_TIMEOUT"
	TCPRefused           = "TCP_REFUSED"
	TCPTimeout           = "TCP_TIMEOUT"
	TCPReset             = "TCP_RESET"
	TLSHandshake         = "TLS_HANDSHAKE"
	TLSExpired           = "TLS_EXPIRED"
	TLSUntrusted         = "TLS_UNTRUSTED"
	TLSHostname          = "TLS_HOSTNAME"
	HTTP5xx              = "HTTP_5XX"
	HTTP4xx              = "HTTP_4XX"
	HTTPUnexpectedStatus = "HTTP_UNEXPECTED_STATUS"
	TooManyRedirects     = "TOO_MANY_REDIRECTS"
	TimeoutTTFB          = "TIMEOUT_TTFB"
	TimeoutBody          = "TIMEOUT_BODY"
	LatencyExceeded      = "LATENCY_EXCEEDED"
	KeywordMissing       = "KEYWORD_MISSING"
	KeywordPresent       = "KEYWORD_PRESENT"
	BlockedUnsafeTarget  = "BLOCKED_UNSAFE_TARGET"
	UnknownError         = "UNKNOWN_ERROR"
)

// Check phases, used to name a timeout after the phase that was in progress.
const (
	phaseDNS     = "dns"
	phaseConnect = "connect"
	phaseTLS     = "tls"
	phaseTTFB    = "ttfb"
	phaseBody    = "body"
)

var (
	errTooManyRedirects = errors.New("checks: more than 3 redirects")
	errMailPort         = errors.New("checks: redirect to port 25")
)

// classErr carries a class decided where the error happened (the dialer).
type classErr struct {
	class string
	err   error
}

func (e *classErr) Error() string { return e.err.Error() }
func (e *classErr) Unwrap() error { return e.err }

func isTimeout(err error) bool {
	if errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled) {
		return true
	}
	var ne net.Error
	return errors.As(err, &ne) && ne.Timeout()
}

func classifyDNS(err error) string {
	var de *net.DNSError
	switch {
	case isTimeout(err):
		return DNSTimeout
	case errors.As(err, &de) && de.IsNotFound:
		return DNSNXDomain
	default:
		return DNSServFail
	}
}

func classifyDial(err error) string {
	switch {
	case errors.Is(err, syscall.ECONNREFUSED):
		return TCPRefused
	case errors.Is(err, syscall.ECONNRESET):
		return TCPReset
	case isTimeout(err):
		return TCPTimeout
	default:
		return ""
	}
}

// classify names the error of a failed check. phase is the phase in progress when it failed.
func classify(err error, phase string) string {
	var ce *classErr
	if errors.As(err, &ce) && ce.class != "" {
		return ce.class
	}
	if errors.Is(err, errTooManyRedirects) {
		return TooManyRedirects
	}
	var invalid x509.CertificateInvalidError
	var hostname x509.HostnameError
	var unknown x509.UnknownAuthorityError
	var verify *tls.CertificateVerificationError
	switch {
	case errors.As(err, &invalid):
		if invalid.Reason == x509.Expired {
			return TLSExpired
		}
		return TLSUntrusted
	case errors.As(err, &hostname):
		return TLSHostname
	case errors.As(err, &unknown), errors.As(err, &verify):
		return TLSUntrusted
	}
	if isTimeout(err) {
		switch phase {
		case phaseDNS:
			return DNSTimeout
		case phaseConnect:
			return TCPTimeout
		case phaseTLS:
			return TLSHandshake
		case phaseTTFB:
			return TimeoutTTFB
		case phaseBody:
			return TimeoutBody
		}
	}
	switch {
	case phase == phaseTLS:
		return TLSHandshake
	case errors.Is(err, syscall.ECONNRESET):
		return TCPReset
	case errors.Is(err, syscall.ECONNREFUSED):
		return TCPRefused
	case phase == phaseTTFB && (errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF)):
		return TCPReset
	}
	return UnknownError
}
