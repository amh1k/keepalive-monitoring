package probe

import (
	"context"
	"encoding/base64"
	"net/http"
	"strconv"
	"testing"
	"time"

	"github.com/aws/aws-lambda-go/events"
	"google.golang.org/protobuf/proto"

	"github.com/amh1k/keepalive-monitoring/pkg/kapb"
	"github.com/amh1k/keepalive-monitoring/pkg/probeauth"
)

func TestLambdaAdapter(t *testing.T) {
	srv, _ := countingServer(t, 0, 200)
	h := NewHandler(testConfig())
	now := time.Now().UnixMilli()
	body, _ := proto.Marshal(makeBatch("fra", now, srv.URL))

	resp, err := LambdaHandler(h)(context.Background(), events.LambdaFunctionURLRequest{
		Headers: map[string]string{
			"x-keepalive-timestamp": strconv.FormatInt(now, 10),
			"x-keepalive-signature": probeauth.Sign(testSecret, now, body),
		},
		Body:            base64.StdEncoding.EncodeToString(body),
		IsBase64Encoded: true,
	})
	if err != nil || resp.StatusCode != http.StatusOK {
		t.Fatalf("status %d, err %v", resp.StatusCode, err)
	}
	if resp.Headers["Content-Type"] != "application/x-protobuf" || !resp.IsBase64Encoded {
		t.Fatalf("response: %+v", resp)
	}
	raw, err := base64.StdEncoding.DecodeString(resp.Body)
	if err != nil {
		t.Fatal(err)
	}
	res := &kapb.CheckBatchResult{}
	if err := proto.Unmarshal(raw, res); err != nil || len(res.Results) != 1 || !res.Results[0].Ok {
		t.Fatalf("result %v, err %v", res, err)
	}

	bad, _ := LambdaHandler(h)(context.Background(), events.LambdaFunctionURLRequest{Body: "x", Headers: map[string]string{}})
	if bad.StatusCode != http.StatusUnauthorized || bad.Body != "" {
		t.Fatalf("unsigned: %+v", bad)
	}
}
