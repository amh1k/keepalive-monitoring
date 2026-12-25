// Command probe runs signed check batches, as a Lambda function URL or a local HTTP server.
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/aws/aws-lambda-go/lambda"

	"github.com/amh1k/keepalive-monitoring/pkg/checks"
	"github.com/amh1k/keepalive-monitoring/pkg/svc"
	"github.com/amh1k/keepalive-monitoring/services/probe/internal/probe"
)

var version = "dev"

const minSecretBytes = 32

func main() {
	os.Exit(exitCode(os.Args[1:]))
}

func exitCode(args []string) int {
	if err := run(args); err != nil {
		fmt.Fprintln(os.Stderr, "probe:", err)
		return 1
	}
	return 0
}

func run(args []string) error {
	fs := flag.NewFlagSet("probe", flag.ContinueOnError)
	httpAddr := fs.String("http", "", "listen address for the local server; empty = Lambda mode when AWS_LAMBDA_RUNTIME_API is set")
	region := fs.String("region", svc.Env("KA_REGION", ""), "region code, e.g. fra (default $KA_REGION)")
	if err := fs.Parse(args); err != nil {
		return err
	}

	lambdaMode := *httpAddr == "" && os.Getenv("AWS_LAMBDA_RUNTIME_API") != ""
	if !lambdaMode && *httpAddr == "" {
		return errors.New("--http is required outside Lambda")
	}
	allowCSV := os.Getenv("KA_PROBE_ALLOW_CIDRS")
	if lambdaMode && allowCSV != "" {
		return errors.New("KA_PROBE_ALLOW_CIDRS is for tests only and is refused in Lambda mode")
	}
	if *region == "" {
		return errors.New("--region or KA_REGION is required")
	}
	secret := os.Getenv("KA_PROBE_SECRET")
	if len(secret) < minSecretBytes {
		return fmt.Errorf("KA_PROBE_SECRET must be at least %d bytes", minSecretBytes)
	}
	allow, err := checks.ParsePrefixes(allowCSV)
	if err != nil {
		return fmt.Errorf("KA_PROBE_ALLOW_CIDRS: %w", err)
	}
	var canaries []string
	for _, c := range strings.Split(os.Getenv("KA_PROBE_CANARIES"), ",") {
		if c = strings.TrimSpace(c); c != "" {
			canaries = append(canaries, c)
		}
	}

	probeID := "local:" + *region
	if lambdaMode {
		probeID = "aws:" + os.Getenv("AWS_REGION")
	}
	log := svc.Logger("probe")
	h := probe.NewHandler(probe.Config{
		Region:   *region,
		ProbeID:  probeID,
		Version:  version,
		BotURL:   svc.Env("KA_BOT_URL", "https://github.com/amh1k/keepalive-monitoring"),
		Secret:   []byte(secret),
		Allow:    allow,
		Canaries: canaries,
		Log:      log,
	})

	if lambdaMode {
		log.Info("probe starting", "mode", "lambda", "region", *region, "probe_id", probeID, "version", version)
		lambda.Start(probe.LambdaHandler(h))
		return nil
	}

	ctx, stop := svc.SignalContext()
	defer stop()
	srv := &http.Server{Addr: *httpAddr, Handler: h, ReadHeaderTimeout: 10 * time.Second}
	errCh := make(chan error, 1)
	go func() { errCh <- srv.ListenAndServe() }()
	log.Info("probe starting", "mode", "http", "addr", *httpAddr, "region", *region, "probe_id", probeID, "version", version, "allow_cidrs", allowCSV)
	select {
	case err := <-errCh:
		return err
	case <-ctx.Done():
	}
	shutdown, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()
	return srv.Shutdown(shutdown)
}
