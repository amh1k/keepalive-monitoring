// Package kapb holds the Go code generated from proto/keepalive/v1 (`npm run proto`), plus this
// file, which is written by hand.
package kapb

import (
	"google.golang.org/protobuf/encoding/protojson"
	"google.golang.org/protobuf/proto"
)

// UnmarshalJSON decodes a Redis pub/sub payload (events.proto). Unknown fields are ignored, so a
// producer can add a field without breaking consumers that haven't been redeployed yet;
// protojson.Unmarshal would reject them.
func UnmarshalJSON(b []byte, m proto.Message) error {
	return protojson.UnmarshalOptions{DiscardUnknown: true}.Unmarshal(b, m)
}

// MarshalJSON encodes a Redis pub/sub payload. The output isn't byte-stable between runs
// (protojson varies whitespace on purpose), so compare decoded messages, never bytes.
func MarshalJSON(m proto.Message) ([]byte, error) {
	return protojson.Marshal(m)
}
