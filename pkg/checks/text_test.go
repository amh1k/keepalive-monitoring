package checks

import (
	"strings"
	"testing"
	"unicode/utf8"
)

func TestSanitize(t *testing.T) {
	got := Sanitize("\x00\xffboom\x00", 512)
	if got != "boom" {
		t.Errorf("got %q", got)
	}
	long := strings.Repeat("é", 300) // 600 bytes
	got = Sanitize(long, 511)
	if !utf8.ValidString(got) || len(got) > 511 || len(got) != 510 {
		t.Errorf("cut badly: len %d valid %v", len(got), utf8.ValidString(got))
	}
}
