package evaluator

import (
	"bytes"
	"encoding/json"
	"os"
	"testing"
	"time"
)

func TestNoticeGolden(t *testing.T) {
	c := Cert{NotAfter: time.Date(2027, 1, 5, 10, 12, 0, 0, time.UTC), Issuer: "R11"}
	cfg := MonitorConfig{Name: "Shop", Target: "https://example.com:8443/x?token=s"}
	n := certNotice("7a1d9c3e-2f4b-4e8a-b6c5-0d1e2f3a4b5c", cfg, c, 14, time.Date(2026, 12, 22, 10, 13, 0, 0, time.UTC))
	b, err := noticeJSON(n)
	if err != nil {
		t.Fatal(err)
	}
	var got bytes.Buffer
	if err := json.Indent(&got, b, "", "  "); err != nil {
		t.Fatal(err)
	}
	got.WriteByte('\n')
	want, err := os.ReadFile(fixtureDir + "notice_payload_cert.json")
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got.Bytes(), want) {
		t.Errorf("got %s\nwant %s", got.Bytes(), want)
	}
}

func TestNoticeLimits(t *testing.T) {
	b, err := noticeJSON(Notice{Event: "REGRESSION", Facts: make([]Fact, 9)})
	if err != nil {
		t.Fatal(err)
	}
	var n Notice
	if err := json.Unmarshal(b, &n); err != nil || n.V != 1 || len(n.Facts) != maxFacts {
		t.Fatalf("%s: %v", b, err)
	}
	b, _ = noticeJSON(Notice{Event: "REGRESSION"})
	if !bytes.Contains(b, []byte(`"facts":[],"data":{}`)) {
		t.Fatalf("empty facts and data must not be null: %s", b)
	}
}
