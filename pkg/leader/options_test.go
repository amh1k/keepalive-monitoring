package leader

import (
	"testing"
	"time"
)

// The lock connection's Postgres settings are whole milliseconds, derived from CheckInterval. A
// shorter interval would round down to 0, which turns idle_session_timeout and
// client_connection_check_interval off.
func TestCheckIntervalIsAtLeastOneMillisecond(t *testing.T) {
	for _, tc := range []struct{ in, want time.Duration }{
		{0, time.Second}, // default
		{500 * time.Microsecond, time.Millisecond},
		{time.Millisecond, time.Millisecond},
		{200 * time.Millisecond, 200 * time.Millisecond},
	} {
		if got := New("", 1, Options{CheckInterval: tc.in}).opts.CheckInterval; got != tc.want {
			t.Errorf("CheckInterval %v became %v, want %v", tc.in, got, tc.want)
		}
	}
}
