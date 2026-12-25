package scheduler

import (
	"regexp"
	"strings"
	"time"
	_ "time/tzdata" // the zones don't depend on the image

	"github.com/robfig/cron/v3"
)

// Schedule errors as users see them, next to the expression (heartbeats.schedule_error, at most 200
// characters). A wrong field has its own text in cronFields.
const (
	cronNotFive = "A schedule has five fields: minute, hour, day of the month, month and day of the week, such as 0 3 * * *."
	cronBadChar = "A schedule can only have letters, digits and the characters * / , and - in its fields."
	cronUnread  = "This schedule can't be read. Check its five fields."
	cronNever   = "This schedule never runs, because its date doesn't exist."
	cronTooRare = "This schedule doesn't run every year. It must run at least once every 366 days."
	cronBadZone = "This time zone isn't known. Choose another one."
)

var cronFields = [5]string{
	"The minute (first field) isn't valid. Use 0 to 59.",
	"The hour (second field) isn't valid. Use 0 to 23.",
	"The day of the month (third field) isn't valid. Use 1 to 31.",
	"The month (fourth field) isn't valid. Use 1 to 12 or JAN to DEC.",
	"The day of the week (fifth field) isn't valid. Use 0 to 6 or SUN to SAT. Sunday is 0, not 7.",
}

var (
	cronParser = cron.NewParser(cron.Minute | cron.Hour | cron.Dom | cron.Month | cron.Dow)
	cronChars  = regexp.MustCompile(`^[0-9A-Za-z*/,-]+$`)
)

// cronPlan is a cron expression in its time zone, or the problem with it.
type cronPlan struct {
	schedule cron.Schedule
	zone     *time.Location
	problem  string // "" = the schedule can be used
}

// newCronPlan reads an expression a user wrote. It never panics.
func newCronPlan(expr, zone string) (p *cronPlan) {
	defer func() {
		if recover() != nil {
			p = &cronPlan{problem: cronUnread}
		}
	}()
	fields := strings.Fields(expr)
	if len(fields) != len(cronFields) {
		return &cronPlan{problem: cronNotFive}
	}
	for i, f := range fields {
		if !cronChars.MatchString(f) {
			return &cronPlan{problem: cronBadChar}
		}
		// Each field alone, to name the wrong one. The parser reads "," as a field without values, and
		// Next would then try every minute of five years.
		alone := [5]string{"*", "*", "*", "*", "*"}
		alone[i] = f
		if _, err := cronParser.Parse(strings.Join(alone[:], " ")); err != nil || strings.Contains(","+f+",", ",,") {
			return &cronPlan{problem: cronFields[i]}
		}
	}
	s, err := cronParser.Parse(strings.Join(fields, " "))
	if err != nil {
		return &cronPlan{problem: cronUnread}
	}
	// Only 29 February is missing from an ordinary year, so a schedule that runs in 2027 runs every
	// year. In UTC the answer depends on neither the clock nor a clock change.
	switch first := s.Next(time.Date(2026, 12, 31, 23, 59, 0, 0, time.UTC)); {
	case first.IsZero():
		return &cronPlan{problem: cronNever}
	case first.Year() != 2027:
		return &cronPlan{problem: cronTooRare}
	}
	loc, err := time.LoadLocation(zone)
	if err != nil || loc == time.Local {
		return &cronPlan{problem: cronBadZone}
	}
	return &cronPlan{schedule: s, zone: loc}
}

// nextExpected skips the second pass of an hour that the clocks repeat: most crons run a job once that night.
func nextExpected(s cron.Schedule, after time.Time) time.Time {
	const wall = "2006-01-02 15:04"
	for t := s.Next(after); !t.IsZero(); t = s.Next(t) {
		if t.Add(-time.Hour).Format(wall) != t.Format(wall) {
			return t
		}
	}
	return time.Time{} // never runs
}

// next returns the first expected time after t; zero when there is none.
func (p *cronPlan) next(t time.Time) time.Time {
	if p.problem != "" {
		return time.Time{}
	}
	t = t.In(p.zone)
	next := nextExpected(p.schedule, t)
	// On its way to a date the library jumps over a day that has no midnight (clocks go forward at
	// 00:00 in Cairo or Santiago), but it finds that day's run when it starts inside the day. So ask
	// again from every clock change before the answer: any start then gives the same times.
	for _, change := t.ZoneBounds(); !change.IsZero() && change.Before(next); _, change = change.ZoneBounds() {
		if early := nextExpected(p.schedule, change.Add(-time.Second)); early.Before(next) {
			return early
		}
	}
	return next
}

// last returns the latest expected time after from and at or before to; zero when there is none.
// It halves the range instead of stepping through it: a job that runs every minute and has been
// silent for a year has half a million expected times.
func (p *cronPlan) last(from, to time.Time) time.Time {
	last := p.next(from)
	if last.IsZero() || last.After(to) {
		return time.Time{}
	}
	for to.Sub(last) >= time.Minute { // expected times are whole minutes
		mid := last.Add(to.Sub(last) / 2)
		if t := p.next(mid); t.IsZero() || t.After(to) {
			to = mid
		} else {
			last = t
		}
	}
	return last
}
