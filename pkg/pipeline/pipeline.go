// Package pipeline holds the Redis names and the stream entry encoding shared by the scheduler
// and the evaluator.
package pipeline

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"time"

	"google.golang.org/protobuf/proto"

	"github.com/amh1k/keepalive-monitoring/pkg/kapb"
)

const (
	// ResultsStream is the stream the scheduler appends results and watermarks to.
	ResultsStream = "ka:results"
	// EvaluatorsGroup is the consumer group the evaluators read ResultsStream with.
	EvaluatorsGroup = "evaluators"
	// DeadLetterStream receives entries delivered too many times.
	DeadLetterStream = "ka:results:dead"
	// MonitorEvents is the channel monitor changes are published on.
	MonitorEvents = "ka:events:monitor"
	// OutboxEvents is the channel the evaluator and the API nudge the notifier on (an OutboxEvent).
	OutboxEvents = "ka:events:outbox"
	// HeartbeatEvents is the channel the API nudges the scheduler on after a cron job ping (a HeartbeatEvent).
	HeartbeatEvents = "ka:events:heartbeat"
)

// Whether cron job pings could reach us (D84). Written and read by the scheduler leader.
const (
	// IngestOKKey holds the last time the public ping path answered, in Unix ms.
	IngestOKKey = "ka:hb:ingest_ok_at"
	// IngestGapsKey is a sorted set of the times it didn't: "<fromMs>-<toMs>", scored by the end.
	IngestGapsKey = "ka:hb:gaps"
)

// Break-it fast lane (D59).
const (
	// MaxFollowUps caps the follow-up rounds one OP_FAST_LANE event asks for.
	MaxFollowUps = 6
	// FollowUpEvery is the gap between follow-up rounds.
	FollowUpEvery = 10 * time.Second
)

// ChaosKey returns the Redis key holding a demo session's chaos mode (written by the API, read by
// the chaos target).
func ChaosKey(sessionID string) string { return "ka:chaos:" + sessionID }

// FastLaneKey returns the Redis counter of fast-lane invocations in t's UTC month (D60).
func FastLaneKey(t time.Time) string { return "ka:fastlane:" + t.UTC().Format("200601") }

// Stream entry field names.
const (
	fieldData        = "d"
	fieldTraceparent = "tp"
)

// LiveChannel returns the channel live updates for one monitor are published on.
func LiveChannel(monitorID string) string { return "ka:live:" + monitorID }

// Encode turns a result entry into stream fields: "d" holds the protobuf, "tp" the traceparent.
func Encode(e *kapb.ResultEntry, traceparent string) (map[string]any, error) {
	b, err := proto.Marshal(e)
	if err != nil {
		return nil, fmt.Errorf("encode result entry: %w", err)
	}
	return map[string]any{fieldData: b, fieldTraceparent: traceparent}, nil
}

// Decode reads stream fields written by Encode. It returns the entry and its traceparent
// ("" when absent).
func Decode(values map[string]any) (*kapb.ResultEntry, string, error) {
	raw, ok := values[fieldData]
	if !ok {
		return nil, "", errors.New("decode result entry: missing field d")
	}
	var b []byte
	switch v := raw.(type) {
	case string:
		b = []byte(v)
	case []byte:
		b = v
	default:
		return nil, "", fmt.Errorf("decode result entry: field d has type %T", raw)
	}
	e := &kapb.ResultEntry{}
	if err := proto.Unmarshal(b, e); err != nil {
		return nil, "", fmt.Errorf("decode result entry: %w", err)
	}
	tp, _ := values[fieldTraceparent].(string)
	return e, tp, nil
}

// NewTraceparent returns a random, sampled W3C traceparent: "00-<32 hex>-<16 hex>-01".
func NewTraceparent() string {
	var b [24]byte
	_, _ = rand.Read(b[:]) // crypto/rand.Read never fails
	return "00-" + hex.EncodeToString(b[:16]) + "-" + hex.EncodeToString(b[16:]) + "-01"
}

// ValidTraceparent reports whether tp is a version-00 W3C traceparent in lowercase hex with
// non-zero trace and parent ids.
func ValidTraceparent(tp string) bool {
	if len(tp) != 55 || tp[2] != '-' || tp[35] != '-' || tp[52] != '-' || tp[:2] != "00" {
		return false
	}
	for _, part := range []string{tp[3:35], tp[36:52], tp[53:]} {
		if !lowerHex(part) {
			return false
		}
	}
	return !allZero(tp[3:35]) && !allZero(tp[36:52])
}

// TraceID returns the 32-hex trace id of a valid traceparent, else "".
func TraceID(tp string) string {
	if !ValidTraceparent(tp) {
		return ""
	}
	return tp[3:35]
}

func lowerHex(s string) bool {
	for i := 0; i < len(s); i++ {
		if c := s[i]; !(c >= '0' && c <= '9' || c >= 'a' && c <= 'f') {
			return false
		}
	}
	return true
}

func allZero(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] != '0' {
			return false
		}
	}
	return true
}
