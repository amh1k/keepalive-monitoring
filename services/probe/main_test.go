package main

import (
	"os"
	"os/exec"
	"strings"
	"testing"
)

func TestLambdaModeRefusesAnAllowList(t *testing.T) {
	if os.Getenv("PROBE_SUBPROCESS") == "1" {
		os.Exit(exitCode(nil))
	}
	cmd := exec.Command(os.Args[0], "-test.run=^TestLambdaModeRefusesAnAllowList$")
	cmd.Env = append(os.Environ(),
		"PROBE_SUBPROCESS=1",
		"AWS_LAMBDA_RUNTIME_API=127.0.0.1:9001",
		"KA_PROBE_ALLOW_CIDRS=10.0.0.0/8",
		"KA_REGION=fra",
		"KA_PROBE_SECRET=0123456789abcdef0123456789abcdef",
	)
	out, err := cmd.CombinedOutput()
	ee, ok := err.(*exec.ExitError)
	if !ok || ee.ExitCode() != 1 {
		t.Fatalf("want exit 1, got %v; output:\n%s", err, out)
	}
	if !strings.Contains(string(out), "KA_PROBE_ALLOW_CIDRS") {
		t.Fatalf("message should name the variable:\n%s", out)
	}
}
