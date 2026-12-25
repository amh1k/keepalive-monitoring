package probeauth

import (
	"errors"
	"strconv"
	"testing"
	"time"
)

func TestSignAndVerify(t *testing.T) {
	secret := []byte("0123456789abcdef0123456789abcdef")
	now := time.UnixMilli(1_700_000_000_000)
	body := []byte("hello batch")
	ts := now.UnixMilli()
	sig := Sign(secret, ts, body)
	tsStr := strconv.FormatInt(ts, 10)

	got, err := Verify(secret, tsStr, sig, body, now)
	if err != nil || got != ts {
		t.Fatalf("round trip: got %d, %v", got, err)
	}

	flipped := append([]byte(nil), body...)
	flipped[0] ^= 1
	if _, err := Verify(secret, tsStr, sig, flipped, now); !errors.Is(err, ErrBadSignature) {
		t.Fatalf("flipped byte: %v", err)
	}
	if _, err := Verify(secret, tsStr, "v1=zz", body, now); !errors.Is(err, ErrBadSignature) {
		t.Fatalf("bad hex: %v", err)
	}

	for _, off := range []time.Duration{-31 * time.Second, 31 * time.Second} {
		sent := now.Add(off).UnixMilli()
		s := Sign(secret, sent, body)
		if _, err := Verify(secret, strconv.FormatInt(sent, 10), s, body, now); !errors.Is(err, ErrStale) {
			t.Fatalf("offset %v: %v", off, err)
		}
	}
	for _, off := range []time.Duration{-30 * time.Second, 30 * time.Second} {
		sent := now.Add(off).UnixMilli()
		if _, err := Verify(secret, strconv.FormatInt(sent, 10), Sign(secret, sent, body), body, now); err != nil {
			t.Fatalf("offset %v should pass: %v", off, err)
		}
	}
}
