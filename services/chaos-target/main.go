// Command chaos-target is the guests' demo target (docs/PRODUCT_SPEC.md section 6.9, M4 D56):
// plain HTTP on KA_CHAOS_ADDR for target.<domain> (behind Caddy), and the same handler over TLS
// with an expired self-signed certificate on KA_CHAOS_TLS_ADDR for expired.target.<domain>.
// It reads each session's mode from Redis and never touches Postgres.
package main

import (
	"context"
	"crypto/tls"
	"errors"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/redis/go-redis/v9"

	"github.com/amh1k/keepalive-monitoring/pkg/svc"
	"github.com/amh1k/keepalive-monitoring/services/chaos-target/internal/chaos"
)

func main() {
	if len(os.Args) > 1 && os.Args[1] == "--healthcheck" {
		os.Exit(healthcheck("http://127.0.0.1" + portOf(svc.Env("KA_CHAOS_ADDR", ":8080")) + "/healthz"))
	}
	log := svc.Logger("chaos-target")
	if err := svc.Required("REDIS_URL", "KA_CHAOS_TLS_HOSTS"); err != nil {
		log.Error("config", "err", err)
		os.Exit(1)
	}
	opts, err := redis.ParseURL(os.Getenv("REDIS_URL"))
	if err != nil {
		log.Error("config", "err", err)
		os.Exit(1)
	}
	rdb := redis.NewClient(opts)
	defer rdb.Close()

	cert, err := chaos.ExpiredCertificate(splitHosts(os.Getenv("KA_CHAOS_TLS_HOSTS")))
	if err != nil {
		log.Error("certificate", "err", err)
		os.Exit(1)
	}
	h := chaos.NewHandler(chaos.Config{Modes: chaos.RedisModes(rdb, 200*time.Millisecond), Log: log})
	plain := &http.Server{Addr: svc.Env("KA_CHAOS_ADDR", ":8080"), Handler: h, ReadHeaderTimeout: 5 * time.Second}
	secure := &http.Server{
		Addr: svc.Env("KA_CHAOS_TLS_ADDR", ":8443"), Handler: h, ReadHeaderTimeout: 5 * time.Second,
		TLSConfig: &tls.Config{Certificates: []tls.Certificate{cert}},
	}

	ctx, stop := svc.SignalContext()
	defer stop()
	errc := make(chan error, 2)
	go func() { errc <- plain.ListenAndServe() }()
	go func() { errc <- secure.ListenAndServeTLS("", "") }()
	log.Info("listening", "http", plain.Addr, "https", secure.Addr)

	select {
	case <-ctx.Done():
	case err := <-errc:
		if !errors.Is(err, http.ErrServerClosed) {
			log.Error("serve", "err", err)
		}
	}
	sctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	_ = plain.Shutdown(sctx)
	_ = secure.Shutdown(sctx)
}

func splitHosts(s string) []string {
	var out []string
	for _, h := range strings.Split(s, ",") {
		if h = strings.TrimSpace(h); h != "" {
			out = append(out, h)
		}
	}
	return out
}

func portOf(addr string) string {
	if i := strings.LastIndex(addr, ":"); i >= 0 {
		return addr[i:]
	}
	return ":" + addr
}

// healthcheck GETs url and returns the exit code: 0 on 200, else 1 (the image has no shell or curl).
func healthcheck(url string) int {
	c := &http.Client{Timeout: 2 * time.Second}
	res, err := c.Get(url)
	if err != nil {
		return 1
	}
	res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return 1
	}
	return 0
}
