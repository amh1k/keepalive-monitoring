// Package probeauth signs and verifies the batches the scheduler sends to probes.
package probeauth

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"strconv"
	"strings"
	"time"
)

const (
	HeaderTimestamp = "X-Keepalive-Timestamp"
	HeaderSignature = "X-Keepalive-Signature"
	Window          = 30 * time.Second
)

var (
	ErrBadSignature = errors.New("probeauth: bad signature")
	ErrStale        = errors.New("probeauth: timestamp outside the allowed window")
)

func mac(secret []byte, sentAtMs int64, body []byte) []byte {
	m := hmac.New(sha256.New, secret)
	m.Write([]byte(strconv.FormatInt(sentAtMs, 10)))
	m.Write([]byte{'.'})
	m.Write(body)
	return m.Sum(nil)
}

// Sign returns "v1=" + hex(HMAC-SHA256(secret, "<sentAtMs>." + body)).
func Sign(secret []byte, sentAtMs int64, body []byte) string {
	return "v1=" + hex.EncodeToString(mac(secret, sentAtMs, body))
}

// Verify compares in constant time and accepts |now − sentAt| ≤ Window.
func Verify(secret []byte, timestamp, signature string, body []byte, now time.Time) (int64, error) {
	sentAtMs, err := strconv.ParseInt(timestamp, 10, 64)
	if err != nil {
		return 0, ErrBadSignature
	}
	hexSig, ok := strings.CutPrefix(signature, "v1=")
	if !ok {
		return 0, ErrBadSignature
	}
	got, err := hex.DecodeString(hexSig)
	if err != nil || !hmac.Equal(got, mac(secret, sentAtMs, body)) {
		return 0, ErrBadSignature
	}
	d := now.Sub(time.UnixMilli(sentAtMs))
	if d > Window || d < -Window {
		return 0, ErrStale
	}
	return sentAtMs, nil
}
