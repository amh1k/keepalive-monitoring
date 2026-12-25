package probe

import (
	"context"
	"encoding/base64"
	"net/http"
	"strings"

	"github.com/aws/aws-lambda-go/events"

	"github.com/amh1k/keepalive-monitoring/pkg/probeauth"
)

// LambdaHandler adapts h to a Lambda function URL.
func LambdaHandler(h *Handler) func(context.Context, events.LambdaFunctionURLRequest) (events.LambdaFunctionURLResponse, error) {
	return func(ctx context.Context, req events.LambdaFunctionURLRequest) (events.LambdaFunctionURLResponse, error) {
		body := []byte(req.Body)
		if req.IsBase64Encoded {
			b, err := base64.StdEncoding.DecodeString(req.Body)
			if err != nil {
				return events.LambdaFunctionURLResponse{StatusCode: http.StatusBadRequest}, nil
			}
			body = b
		}
		if len(body) > MaxBodyBytes {
			return events.LambdaFunctionURLResponse{StatusCode: http.StatusRequestEntityTooLarge}, nil
		}
		ctx = WithTraceparent(ctx, header(req.Headers, "traceparent"))
		status, out := h.Handle(ctx, header(req.Headers, probeauth.HeaderTimestamp), header(req.Headers, probeauth.HeaderSignature), body)
		resp := events.LambdaFunctionURLResponse{StatusCode: status}
		if status == http.StatusOK {
			resp.Headers = map[string]string{"Content-Type": contentType}
			resp.Body = base64.StdEncoding.EncodeToString(out)
			resp.IsBase64Encoded = true
		}
		return resp, nil
	}
}

func header(m map[string]string, name string) string {
	if v, ok := m[name]; ok {
		return v
	}
	for k, v := range m {
		if strings.EqualFold(k, name) {
			return v
		}
	}
	return ""
}
