package chaos

import "testing"

func TestParseMode(t *testing.T) {
	for _, s := range []string{"healthy", "down_all", "down_region:sin", "slow:1", "slow:1500", "slow:10000",
		"flaky:0", "flaky:30", "flaky:100", "sleepy", "tls_expired"} {
		m, err := ParseMode(s)
		if err != nil {
			t.Fatalf("%q: %v", s, err)
		}
		if m.String() != s {
			t.Fatalf("%q printed as %q", s, m.String())
		}
	}
	if m, err := ParseMode(""); err != nil || m.Kind != Healthy {
		t.Fatalf(`"" = %v, %v`, m, err)
	}
	for _, s := range []string{"down_region:xx", "down_region:FRA", "down_region", "slow:0", "slow:10001", "slow:01",
		"slow:", "flaky:101", "flaky:-1", "sleepy:1", "healthy:1", "nope", "down_all "} {
		if _, err := ParseMode(s); err == nil {
			t.Fatalf("%q parsed", s)
		}
	}
}
