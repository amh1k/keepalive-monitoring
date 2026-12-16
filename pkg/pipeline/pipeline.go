// Package pipeline holds the Redis names and the stream entry encoding shared by the scheduler
// and the evaluator.
package pipeline

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"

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
)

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
