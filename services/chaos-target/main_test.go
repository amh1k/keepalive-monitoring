package main

import (
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"testing"
)

func TestHealthcheckFlag(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/healthz" {
			w.Write([]byte("ok\n"))
			return
		}
		http.NotFound(w, r)
	}))
	defer srv.Close()
	_, port, _ := net.SplitHostPort(srv.Listener.Addr().String())
	if code := run(t, ":"+port); code != 0 {
		t.Fatalf("with a server: exit %d", code)
	}
	srv.Close()
	if code := run(t, ":"+port); code != 1 {
		t.Fatalf("with nothing listening: exit %d", code)
	}
}

// run re-executes the test binary as `chaos-target --healthcheck`.
func run(t *testing.T, addr string) int {
	t.Helper()
	cmd := exec.Command(os.Args[0], "-test.run=TestHelperMain")
	cmd.Env = append(os.Environ(), "KA_HELPER_MAIN=1", "KA_CHAOS_ADDR="+addr)
	err := cmd.Run()
	if ee, ok := err.(*exec.ExitError); ok {
		return ee.ExitCode()
	}
	if err != nil {
		t.Fatal(err)
	}
	return 0
}

func TestHelperMain(t *testing.T) {
	if os.Getenv("KA_HELPER_MAIN") != "1" {
		t.Skip("helper process")
	}
	os.Args = []string{"chaos-target", "--healthcheck"}
	main()
}
