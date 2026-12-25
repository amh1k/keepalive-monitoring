package checks

import (
	"encoding/json"
	"errors"
	"net/netip"
	"os"
	"testing"
)

type addressFixture struct {
	Blocked []string `json:"blocked"`
	Public  []string `json:"public"`
}

func TestBlockedAddressesMatchTheFixture(t *testing.T) {
	raw, err := os.ReadFile("testdata/addresses.json")
	if err != nil {
		t.Fatal(err)
	}
	var f addressFixture
	if err := json.Unmarshal(raw, &f); err != nil {
		t.Fatal(err)
	}
	if len(f.Blocked) == 0 || len(f.Public) == 0 {
		t.Fatal("fixture is empty")
	}
	for _, s := range f.Blocked {
		if !IsBlocked(netip.MustParseAddr(s)) {
			t.Errorf("IsBlocked(%s) = false, want true", s)
		}
	}
	for _, s := range f.Public {
		if IsBlocked(netip.MustParseAddr(s)) {
			t.Errorf("IsBlocked(%s) = true, want false", s)
		}
	}
}

func TestAllowListOpensOnlyItsPrefixes(t *testing.T) {
	allow, err := ParsePrefixes(" 127.0.0.0/8 ")
	if err != nil {
		t.Fatal(err)
	}
	g := NewGuard(allow)
	if err := g.Check(netip.MustParseAddr("127.0.0.1")); err != nil {
		t.Errorf("127.0.0.1: %v", err)
	}
	for _, s := range []string{"10.0.0.1", "169.254.169.254"} {
		if err := g.Check(netip.MustParseAddr(s)); !errors.Is(err, ErrBlocked) {
			t.Errorf("%s: got %v, want ErrBlocked", s, err)
		}
	}
	if err := g.Check(netip.MustParseAddr("8.8.8.8")); err != nil {
		t.Errorf("8.8.8.8: %v", err)
	}
	if p, err := ParsePrefixes(""); err != nil || p != nil {
		t.Errorf(`ParsePrefixes("") = %v, %v`, p, err)
	}
	if _, err := ParsePrefixes("nope"); err == nil {
		t.Error("ParsePrefixes(nope) gave no error")
	}
}
