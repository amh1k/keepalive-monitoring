package evaluator

import (
	"fmt"
	"reflect"
	"strings"
	"testing"
)

const coldInterval = 15 * minuteMs

// coldSim drives one monitor's checks through Step, 15 minutes apart.
type coldSim struct {
	t      *testing.T
	models Models
	watch  coldWatch
	params detectParams
}

func newColdSim(t *testing.T, regions ...string) *coldSim {
	s := &coldSim{t, Models{}, coldWatch{}, detectParams{TargetHash: "t", WarmFast: warmFast, WarmSlow: warmSlow, Cities: len(regions)}}
	for i := range 20 {
		for _, r := range regions {
			if got := s.step(r, i, 120, 200); got != "fed "+r+"@"+fmt.Sprint(i) {
				t.Fatalf("a normal check: %q", got)
			}
		}
	}
	return s
}

func (s *coldSim) step(region string, round int, ttfb, total int32) string {
	return s.stepAt(region, simStart+int64(round)*coldInterval, ttfb, total)
}

// stepAt returns the outcomes as text: "cold fra@20, fed fra@21".
func (s *coldSim) stepAt(region string, atMs int64, ttfb, total int32) string {
	var out []string
	for _, o := range s.watch.Step(s.models, latencyCheck{Region: region, AtMs: atMs, TotalMs: total, TTFBMs: &ttfb}, s.params) {
		what := "fed"
		if o.Cold {
			what = "cold"
		}
		out = append(out, fmt.Sprintf("%s %s@%d", what, o.Region, (o.AtMs-simStart)/coldInterval))
	}
	return strings.Join(out, ", ")
}

func (s *coldSim) want(got, want string) {
	s.t.Helper()
	if got != want {
		s.t.Errorf("got %q, want %q", got, want)
	}
}

func TestColdStart(t *testing.T) {
	t.Run("another city was normal, before it", func(t *testing.T) {
		s := newColdSim(t, "fra", "iad")
		before := *s.models.Clone()["iad"]
		s.want(s.step("fra", 20, 120, 200), "fed fra@20")
		s.want(s.step("iad", 20, 3000, 3100), "cold iad@20")
		before.LastAtMs = simStart + 20*coldInterval
		if !reflect.DeepEqual(*s.models["iad"], before) {
			t.Error("the model learned from a cold start")
		}
	})
	t.Run("another city was normal, after it", func(t *testing.T) {
		s := newColdSim(t, "fra", "iad")
		s.want(s.step("iad", 20, 3000, 3100), "")
		s.want(s.step("fra", 20, 120, 200), "fed fra@20, cold iad@20")
		s.want(s.step("iad", 21, 120, 200), "fed iad@21")
	})
	t.Run("a normal city in another round doesn't count", func(t *testing.T) {
		s := newColdSim(t, "fra", "iad")
		s.want(s.step("iad", 20, 3000, 3100), "")
		s.want(s.step("fra", 21, 120, 200), "fed fra@21")
	})
	t.Run("the next check was normal", func(t *testing.T) {
		s := newColdSim(t, "fra")
		s.want(s.step("fra", 20, 3000, 3100), "")
		s.want(s.step("fra", 21, 120, 200), "cold fra@20, fed fra@21")
	})
	t.Run("all cities slow and staying slow", func(t *testing.T) {
		s := newColdSim(t, "fra", "iad")
		s.want(s.step("fra", 20, 3000, 3100), "")
		s.want(s.step("iad", 20, 3000, 3100), "")
		s.want(s.step("fra", 21, 3000, 3100), "fed fra@20, fed fra@21")
		s.want(s.step("iad", 21, 3000, 3100), "fed iad@20, fed iad@21")
		if n := s.models["fra"].N; n != 22 {
			t.Errorf("the model has %d checks, want 22", n)
		}
	})
	t.Run("a slow connect", func(t *testing.T) {
		s := newColdSim(t, "fra")
		s.want(s.step("fra", 20, 1000, 3000), "fed fra@20")
	})
	t.Run("not slow enough", func(t *testing.T) {
		s := newColdSim(t, "fra")
		s.want(s.step("fra", 20, 619, 650), "fed fra@20") // 499 ms more
		s.want(s.step("fra", 21, 620, 650), "")
	})
	t.Run("the host had no time to fall asleep", func(t *testing.T) {
		s := newColdSim(t, "fra")
		last := simStart + 19*coldInterval
		if got := s.stepAt("fra", last+5*minuteMs-1, 3000, 3100); !strings.HasPrefix(got, "fed") {
			t.Errorf("got %q", got)
		}
		s.params.MaySleep = true
		if got := s.stepAt("fra", last+6*minuteMs, 3000, 3100); got != "" {
			t.Errorf("may_sleep: got %q", got)
		}
	})
	t.Run("a check without a first byte", func(t *testing.T) {
		s := newColdSim(t, "fra")
		c := latencyCheck{Region: "fra", AtMs: simStart + 20*coldInterval, TotalMs: 9000}
		if out := s.watch.Step(s.models, c, s.params); len(out) != 1 || out[0].Cold {
			t.Errorf("got %+v", out)
		}
	})
	t.Run("seen before", func(t *testing.T) {
		s := newColdSim(t, "fra", "iad")
		s.want(s.step("fra", 20, 3000, 3100), "")
		s.want(s.step("fra", 20, 3000, 3100), "") // the waiting check again
		s.want(s.step("iad", 20, 120, 200), "fed iad@20, cold fra@20")
		s.want(s.step("fra", 20, 3000, 3100), "") // the confirmed one again
		s.want(s.step("fra", 19, 120, 200), "")
	})
	t.Run("failover drops the waiting check", func(t *testing.T) {
		s := newColdSim(t, "fra")
		s.want(s.step("fra", 20, 3000, 3100), "")
		s.watch = coldWatch{}
		s.want(s.step("fra", 21, 120, 200), "fed fra@21")
	})
	t.Run("a new target drops the waiting check", func(t *testing.T) {
		s := newColdSim(t, "fra")
		s.want(s.step("fra", 20, 3000, 3100), "")
		s.params.TargetHash = "other"
		s.want(s.step("fra", 21, 120, 200), "fed fra@21")
		if s.models["fra"].N != 1 {
			t.Error("the model didn't start again")
		}
	})
	t.Run("a clone leaves the original alone", func(t *testing.T) {
		s := newColdSim(t, "fra")
		s.want(s.step("fra", 20, 3000, 3100), "")
		models, watch := s.models, s.watch
		for range 2 { // as when the first commit failed
			s.models, s.watch = models.Clone(), watch.Clone()
			s.want(s.step("fra", 21, 120, 200), "cold fra@20, fed fra@21")
		}
	})
}
