package scheduler

import (
	"encoding/json"
	"os"
	"testing"
)

// The web app repeats the default quorum in TypeScript and runs the same cases.
func TestQuorumSharedCases(t *testing.T) {
	b, err := os.ReadFile("../../../../proto/testdata/round_rules.json")
	if err != nil {
		t.Fatal(err)
	}
	var f struct {
		Majority []struct {
			Regions int
			Quorum  int32
		}
	}
	if err := json.Unmarshal(b, &f); err != nil {
		t.Fatal(err)
	}
	if len(f.Majority) == 0 {
		t.Fatal("no cases")
	}
	for _, c := range f.Majority {
		if got := Quorum(Monitor{Regions: make([]string, c.Regions)}); got != c.Quorum {
			t.Errorf("%d regions: got %d, want %d", c.Regions, got, c.Quorum)
		}
	}
}
