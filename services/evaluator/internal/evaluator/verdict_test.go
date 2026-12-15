package evaluator

import (
	"testing"

	"pgregory.net/rapid"
)

func TestDecide(t *testing.T) {
	ok := Vote{OK: true, Eligible: true}
	fail := Vote{OK: false, Eligible: true}
	inel := Vote{OK: false, Eligible: false}
	cases := []struct {
		expected, quorum int
		votes            []Vote
		v                Verdict
		rep, fails       int
	}{
		{3, 2, []Vote{ok, ok, ok}, Up, 3, 0},
		{3, 2, []Vote{ok, ok, fail}, Degraded, 3, 1},
		{3, 2, []Vote{ok, fail, fail}, Down, 3, 2},
		{3, 2, []Vote{fail, fail, fail}, Down, 3, 3},
		{3, 2, []Vote{fail, fail}, Down, 2, 2},
		{3, 2, []Vote{ok, fail}, Degraded, 2, 1},
		{3, 2, []Vote{fail, inel, inel}, Unknown, 1, 1},
		{3, 2, nil, Unknown, 0, 0},
		{3, 3, []Vote{ok, fail, fail}, Degraded, 3, 2},
		{2, 2, []Vote{ok, fail}, Degraded, 2, 1},
		{1, 1, []Vote{fail}, Down, 1, 1},
		{1, 1, []Vote{inel}, Unknown, 0, 0},
	}
	for i, c := range cases {
		v, rep, f := Decide(c.expected, c.quorum, c.votes)
		if v != c.v || rep != c.rep || f != c.fails {
			t.Errorf("case %d: got %s %d %d, want %s %d %d", i, v, rep, f, c.v, c.rep, c.fails)
		}
	}
}

func TestOneFailingRegionIsNeverDown(t *testing.T) {
	rapid.Check(t, func(t *rapid.T) {
		n := rapid.IntRange(3, 8).Draw(t, "regions")
		bad := rapid.IntRange(0, n-1).Draw(t, "bad")
		votes := make([]Vote, n)
		for i := range votes {
			votes[i] = Vote{OK: i != bad, Eligible: true}
			if i != bad && rapid.Bool().Draw(t, "ineligible") {
				votes[i].Eligible = false
			}
		}
		if v, _, _ := Decide(n, n/2+1, votes); v == Down {
			t.Fatalf("one failure gave DOWN: %+v", votes)
		}
	})
}

func TestUnknownExactlyWhenTooFewReport(t *testing.T) {
	rapid.Check(t, func(t *rapid.T) {
		n := rapid.IntRange(1, 8).Draw(t, "regions")
		q := rapid.IntRange(1, n).Draw(t, "quorum")
		k := rapid.IntRange(0, n).Draw(t, "votes")
		votes := make([]Vote, k)
		for i := range votes {
			votes[i] = Vote{OK: rapid.Bool().Draw(t, "ok"), Eligible: rapid.Bool().Draw(t, "eligible")}
		}
		v, rep, _ := Decide(n, q, votes)
		if (v == Unknown) != (rep < min(2, n)) {
			t.Fatalf("verdict %s with reporting %d of %d", v, rep, n)
		}
	})
}
