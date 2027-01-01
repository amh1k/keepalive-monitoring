package evaluator

import (
	"encoding/json"
	"os"
	"testing"
	"time"
)

// The web app's replay of a round and the API repeat these rules in TypeScript and run the same cases
// (apps/web/tests/unit/follow-rule.test.ts, apps/api/tests/unit/monitors/round.test.ts).
type roundRules struct {
	Decide []struct {
		Name             string
		Expected, Quorum int
		Votes            []struct{ OK, Eligible bool }
		Verdict          Verdict
		Reporting        int
		Failures         int
	}
	Streak []struct {
		Name                                string
		FailureThreshold, RecoveryThreshold int
		Start                               struct {
			Down, Up int
			Open     bool
		}
		Rounds []Verdict
		After  []struct {
			Down, Up int
			Open     bool
			Effect   *string
		}
	}
}

func loadRoundRules(t *testing.T) roundRules {
	t.Helper()
	b, err := os.ReadFile(fixtureDir + "round_rules.json")
	if err != nil {
		t.Fatal(err)
	}
	var r roundRules
	if err := json.Unmarshal(b, &r); err != nil {
		t.Fatal(err)
	}
	if len(r.Decide) == 0 || len(r.Streak) == 0 {
		t.Fatal("no cases")
	}
	return r
}

func TestDecideSharedCases(t *testing.T) {
	for _, c := range loadRoundRules(t).Decide {
		t.Run(c.Name, func(t *testing.T) {
			votes := make([]Vote, len(c.Votes))
			for i, v := range c.Votes {
				votes[i] = Vote{OK: v.OK, Eligible: v.Eligible}
			}
			v, rep, fails := Decide(c.Expected, c.Quorum, votes)
			if v != c.Verdict || rep != c.Reporting || fails != c.Failures {
				t.Errorf("got %s %d %d, want %s %d %d", v, rep, fails, c.Verdict, c.Reporting, c.Failures)
			}
		})
	}
}

func TestApplySharedCases(t *testing.T) {
	for _, c := range loadRoundRules(t).Streak {
		t.Run(c.Name, func(t *testing.T) {
			if len(c.After) != len(c.Rounds) {
				t.Fatalf("%d rounds, %d states", len(c.Rounds), len(c.After))
			}
			cfg := MonitorConfig{FailureThreshold: c.FailureThreshold, RecoveryThreshold: c.RecoveryThreshold}
			s := MonitorState{ConsecutiveDown: c.Start.Down, ConsecutiveUp: c.Start.Up, OpenIncident: c.Start.Open}
			for i, v := range c.Rounds {
				next, eff, applied := Apply(s, cfg, decided(int64(i+1), v))
				if !applied {
					t.Fatalf("round %d not applied", i)
				}
				s = next
				effect := ""
				switch {
				case eff.Open != nil && eff.Resolve:
					effect = "both"
				case eff.Open != nil:
					effect = "open"
				case eff.Resolve:
					effect = "resolve"
				}
				want, wantEffect := c.After[i], ""
				if want.Effect != nil {
					wantEffect = *want.Effect
				}
				if s.ConsecutiveDown != want.Down || s.ConsecutiveUp != want.Up || s.OpenIncident != want.Open || effect != wantEffect {
					t.Fatalf("after round %d (%s): got down %d up %d open %t effect %q, want %+v effect %q",
						i, v, s.ConsecutiveDown, s.ConsecutiveUp, s.OpenIncident, effect, want, wantEffect)
				}
			}
		})
	}
}

// The API has no other way to tell which round opened or resolved an incident (apps/api/src/monitors/round.ts): the
// round's closed_at is the incident's opened_at or resolved_at, and its alerts are created at that time too.
func TestARoundAndItsIncidentHaveOneTime(t *testing.T) {
	e := newEnv(t)
	q, user := e.seq(t, 2, 2)
	e.subscribe(t, q.mon, user)
	for i, v := range []Verdict{Down, Down, Down, Up, Up} {
		q.round(t, i+1, v)
	}
	for round, column := range map[int]string{2: "opened_at", 5: "resolved_at"} {
		event := map[string]string{"opened_at": "DOWN", "resolved_at": "RECOVERED"}[column]
		if n := e.count(t, `SELECT count(*) FROM rounds r JOIN incidents i ON i.monitor_id = r.monitor_id AND r.closed_at = i.`+column+`
			WHERE r.monitor_id = $1 AND r.scheduled_at = $2
			  AND (SELECT count(*) FROM rounds o WHERE o.monitor_id = r.monitor_id AND o.closed_at = r.closed_at) = 1
			  AND EXISTS (SELECT 1 FROM outbox o WHERE o.incident_id = i.id AND o.created_at = r.closed_at
			              AND o.idempotency_key = 'inc:' || i.id || ':`+event+`:0:' || o.channel_id)`,
			q.mon, time.UnixMilli(sched(round))); n != 1 {
			t.Errorf("round %d has no incident with its time in %s", round, column)
		}
	}
}
