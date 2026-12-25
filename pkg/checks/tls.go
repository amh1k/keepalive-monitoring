package checks

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"net"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/amh1k/keepalive-monitoring/pkg/kapb"
)

const defaultTLSPort = "443"

// TLS checks that a TLS handshake with the target (host[:port]) succeeds and that the
// certificate is trusted and valid for the host. It sends no application data.
func TLS(ctx context.Context, spec *kapb.CheckSpec, opts Options) *kapb.CheckResult {
	r, ctx, cancel := newRun(ctx, spec, opts)
	defer cancel()
	res := &kapb.CheckResult{}

	host, port, err := splitTarget(spec.GetTarget(), defaultTLSPort)
	if err != nil {
		return r.fail(res, UnknownError, err.Error())
	}
	raw, err := r.dial(ctx, "tcp", net.JoinHostPort(host, port))
	if err != nil {
		return r.fail(res, classify(err, r.currentPhase()), err.Error())
	}
	// For an IP address, crypto/tls sends no SNI and verifies the certificate's IP addresses.
	conn := tls.Client(raw, &tls.Config{
		ServerName: strings.TrimSuffix(host, "."),
		RootCAs:    opts.RootCAs,
		MinVersion: tls.VersionTLS12,
	})
	defer conn.Close()

	r.set(func() { r.phase, r.tlsStart = phaseTLS, time.Now() })
	if err := conn.HandshakeContext(ctx); err != nil {
		var verify *tls.CertificateVerificationError
		if errors.As(err, &verify) && len(verify.UnverifiedCertificates) > 0 {
			setCertificate(res, verify.UnverifiedCertificates[0])
		}
		return r.fail(res, classify(err, phaseTLS), err.Error())
	}
	r.set(func() { r.tlsMs = ms(time.Since(r.tlsStart)) })
	if certs := conn.ConnectionState().PeerCertificates; len(certs) > 0 {
		setCertificate(res, certs[0])
	}
	res.Ok = true
	return r.finish(res)
}

// setCertificate copies the leaf's dates and issuer. The certificate may be unverified, and
// one invalid UTF-8 string would make encoding the whole batch result fail, so clean the issuer.
func setCertificate(res *kapb.CheckResult, leaf *x509.Certificate) {
	notBefore, notAfter := leaf.NotBefore.UnixMilli(), leaf.NotAfter.UnixMilli()
	res.TlsNotBeforeMs, res.TlsNotAfterMs = &notBefore, &notAfter
	res.TlsIssuer = CleanIssuer(leaf.Issuer.CommonName)
}

const maxIssuerChars = 100

// CleanIssuer returns an issuer name that is safe to store and show: valid UTF-8 without control
// or invisible formatting characters, at most 100 characters.
func CleanIssuer(s string) string {
	s = strings.TrimSpace(strings.Map(func(r rune) rune {
		if r == utf8.RuneError || unicode.In(r, unicode.Cc, unicode.Cf, unicode.Zl, unicode.Zp) {
			return -1
		}
		return r
	}, s))
	n := 0
	for i := range s {
		if n == maxIssuerChars {
			return s[:i]
		}
		n++
	}
	return s
}
