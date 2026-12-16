package checks

import (
	"strings"
	"unicode/utf8"
)

// Sanitize returns s as valid UTF-8 with NUL bytes and invalid bytes removed,
// cut on a rune boundary to at most maxBytes bytes.
func Sanitize(s string, maxBytes int) string {
	var b strings.Builder
	for i := 0; i < len(s); {
		r, size := utf8.DecodeRuneInString(s[i:])
		i += size
		if r == 0 || (r == utf8.RuneError && size == 1) {
			continue
		}
		if b.Len()+size > maxBytes {
			break
		}
		b.WriteRune(r)
	}
	return b.String()
}
