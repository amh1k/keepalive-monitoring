package evaluator

import (
	"context"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/redis/go-redis/v9"
	"go.opentelemetry.io/otel/metric"
)

// StreamStats describes the results stream and the evaluators' consumer group (D41).
type StreamStats struct {
	Entries, Pending int64
	Lag              int64 // valid only when LagKnown
	LagKnown         bool
	LagSeconds       float64 // newest entry's time minus the oldest pending (else last delivered) entry's time
	OldestAgeSeconds float64 // now minus the oldest entry's time
}

// idMs is the millisecond part of a stream ID.
func idMs(id string) (int64, error) {
	ms, _, _ := strings.Cut(id, "-")
	return strconv.ParseInt(ms, 10, 64)
}

// ReadStreamStats reads the stream's length, its oldest and newest entries, and the group's
// pending count and lag. A missing group is an error.
func ReadStreamStats(ctx context.Context, rdb redis.UniversalClient, stream, group string, now time.Time) (StreamStats, error) {
	var st StreamStats
	groups, err := rdb.XInfoGroups(ctx, stream).Result()
	if err != nil {
		return st, fmt.Errorf("stream stats: %w", err)
	}
	var g *redis.XInfoGroup
	for i := range groups {
		if groups[i].Name == group {
			g = &groups[i]
		}
	}
	if g == nil {
		return st, fmt.Errorf("stream stats: no group %q on %s", group, stream)
	}
	st.Pending = g.Pending
	st.Lag, st.LagKnown = g.Lag, g.Lag >= 0
	if st.Entries, err = rdb.XLen(ctx, stream).Result(); err != nil {
		return st, fmt.Errorf("stream stats: %w", err)
	}
	if st.Entries == 0 {
		return st, nil
	}
	first, err := rdb.XRangeN(ctx, stream, "-", "+", 1).Result()
	if err != nil {
		return st, fmt.Errorf("stream stats: %w", err)
	}
	last, err := rdb.XRevRangeN(ctx, stream, "+", "-", 1).Result()
	if err != nil {
		return st, fmt.Errorf("stream stats: %w", err)
	}
	if len(first) == 0 || len(last) == 0 {
		return st, nil
	}
	oldest, err1 := idMs(first[0].ID)
	newest, err2 := idMs(last[0].ID)
	if err := errors.Join(err1, err2); err != nil {
		return st, fmt.Errorf("stream stats: %w", err)
	}
	st.OldestAgeSeconds = max(0, float64(now.UnixMilli()-oldest)/1000)

	behind := g.LastDeliveredID
	if st.Pending > 0 {
		p, err := rdb.XPending(ctx, stream, group).Result()
		if err != nil {
			return st, fmt.Errorf("stream stats: %w", err)
		}
		behind = p.Lower
	}
	if from, err := idMs(behind); err == nil {
		st.LagSeconds = max(0, float64(newest-from)/1000)
	}
	return st, nil
}

// streamStatsTimeout bounds one read at collection time.
const streamStatsTimeout = 2 * time.Second

// RegisterStreamGauges registers the D41 stream gauges; read runs at each collection.
// results_stream_lag is left out while Redis does not report the lag.
func RegisterStreamGauges(m metric.Meter, read func(context.Context) (StreamStats, error)) error {
	entries, err := m.Int64ObservableGauge("results_stream_entries", metric.WithDescription("entries in ka:results"))
	if err != nil {
		return err
	}
	oldest, err := m.Float64ObservableGauge("results_stream_oldest_age_seconds", metric.WithDescription("age of the oldest entry in ka:results"))
	if err != nil {
		return err
	}
	pending, err := m.Int64ObservableGauge("results_stream_pending", metric.WithDescription("entries delivered to the evaluators but not acknowledged"))
	if err != nil {
		return err
	}
	lag, err := m.Int64ObservableGauge("results_stream_lag", metric.WithDescription("entries not yet delivered to the evaluators"))
	if err != nil {
		return err
	}
	lagSeconds, err := m.Float64ObservableGauge("results_stream_lag_seconds", metric.WithDescription("newest entry's time minus the oldest unprocessed entry's time"))
	if err != nil {
		return err
	}
	_, err = m.RegisterCallback(func(ctx context.Context, o metric.Observer) error {
		ctx, cancel := context.WithTimeout(ctx, streamStatsTimeout)
		defer cancel()
		st, err := read(ctx)
		if err != nil {
			return nil // nothing observed: the series goes stale, which the alerts treat as absent
		}
		o.ObserveInt64(entries, st.Entries)
		o.ObserveFloat64(oldest, st.OldestAgeSeconds)
		o.ObserveInt64(pending, st.Pending)
		if st.LagKnown {
			o.ObserveInt64(lag, st.Lag)
		}
		o.ObserveFloat64(lagSeconds, st.LagSeconds)
		return nil
	}, entries, oldest, pending, lag, lagSeconds)
	return err
}
