package chaos

import (
	"hash/fnv"
	"strconv"
	"time"
)

// Regions are the probe regions, in the order FlakyFails picks from.
var Regions = []string{"fra", "iad", "sin"}

// FlakyFails reports whether region fails now in flaky:<pct> mode. Time is cut into 10 s slots;
// in a slot, with probability pct %, exactly one region (picked by a hash of the session and the
// slot) fails. Independent random failures would open incidents, which "flaky" promises not to
// do (D56): with three regions failing 30 % each, 2 of 3 fail in 21.6 % of rounds.
func FlakyFails(sessionID, region string, pct int, now time.Time) bool {
	slot := now.UnixMilli() / 10_000
	h := fnv.New64a()
	_, _ = h.Write([]byte(sessionID + ":" + strconv.FormatInt(slot, 10)))
	v := h.Sum64()
	return v%100 < uint64(pct) && Regions[(v/100)%uint64(len(Regions))] == region
}
