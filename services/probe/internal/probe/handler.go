// Package probe runs signed check batches sent by the scheduler.
package probe

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/netip"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	"google.golang.org/protobuf/proto"

	"github.com/amh1k/keepalive-monitoring/pkg/checks"
	"github.com/amh1k/keepalive-monitoring/pkg/kapb"
	"github.com/amh1k/keepalive-monitoring/pkg/pipeline"
	"github.com/amh1k/keepalive-monitoring/pkg/probeauth"
)

const (
	MaxChecks      = 50
	MaxBodyBytes   = 1 << 20
	DefaultWorkers = 50
	canaryTimeout  = 5 * time.Second
	contentType    = "application/x-protobuf"
)

// Config configures a Handler.
type Config struct {
	Region, ProbeID, Version, BotURL string
	Secret                           []byte
	Allow                            []netip.Prefix
	Canaries                         []string // URLs; none = always HEALTHY
	Workers                          int      // default 50
	Now                              func() time.Time
	Checks                           checks.Options // tests set Lookup and RootCAs; Guard, UserAgent and Region come from the fields above
	Log                              *slog.Logger   // nil = no logs
}

type traceparentKey struct{}

// WithTraceparent returns ctx carrying the batch's W3C traceparent, for the batch log line.
func WithTraceparent(ctx context.Context, tp string) context.Context {
	return context.WithValue(ctx, traceparentKey{}, tp)
}

func traceparentFrom(ctx context.Context) string {
	tp, _ := ctx.Value(traceparentKey{}).(string)
	return tp
}

// Handler verifies and runs check batches.
type Handler struct {
	cfg    Config
	sem    chan struct{}
	warmed atomic.Bool
}

func NewHandler(cfg Config) *Handler {
	if cfg.Workers <= 0 {
		cfg.Workers = DefaultWorkers
	}
	if cfg.Now == nil {
		cfg.Now = time.Now
	}
	if cfg.Log == nil {
		cfg.Log = slog.New(slog.DiscardHandler)
	}
	cfg.Checks.Guard = checks.NewGuard(cfg.Allow)
	cfg.Checks.UserAgent = "KeepaliveBot/2 (+" + cfg.BotURL + ")"
	cfg.Checks.Region = cfg.Region
	return &Handler{cfg: cfg, sem: make(chan struct{}, cfg.Workers)}
}

// Handle verifies the batch, runs it and returns an HTTP status plus a
// CheckBatchResult body (empty on errors).
func (h *Handler) Handle(ctx context.Context, timestamp, signature string, body []byte) (int, []byte) {
	sentAtMs, err := probeauth.Verify(h.cfg.Secret, timestamp, signature, body, h.cfg.Now())
	if err != nil {
		return http.StatusUnauthorized, nil
	}
	batch := &kapb.CheckBatch{}
	if err := proto.Unmarshal(body, batch); err != nil {
		return http.StatusBadRequest, nil
	}
	if batch.GetSentAtMs() != sentAtMs || batch.GetRegion() != h.cfg.Region || len(batch.GetChecks()) > MaxChecks {
		return http.StatusBadRequest, nil
	}

	coldStart := !h.warmed.Swap(true)
	start := h.cfg.Now()

	healthCh := make(chan kapb.ProbeHealth, 1)
	go func() { healthCh <- h.canaryHealth(ctx) }()

	results := make([]*kapb.CheckResult, len(batch.GetChecks()))
	var wg sync.WaitGroup
	for i, req := range batch.GetChecks() {
		wg.Go(func() {
			select {
			case h.sem <- struct{}{}:
			case <-ctx.Done():
				results[i] = h.fill(req, h.cfg.Now(), &kapb.CheckResult{ErrorClass: checks.UnknownError, ErrorDetail: "probe cancelled before the check started"})
				return
			}
			defer func() { <-h.sem }()
			results[i] = h.run(ctx, req)
		})
	}
	wg.Wait()

	health := <-healthCh
	h.cfg.Log.Info("batch", "batch_id", batch.GetBatchId(), "region", h.cfg.Region, "checks", len(results),
		"ms", h.cfg.Now().Sub(start).Milliseconds(), "health", health.String(), "cold_start", coldStart,
		"trace_id", pipeline.TraceID(traceparentFrom(ctx)))
	out, err := proto.Marshal(&kapb.CheckBatchResult{
		BatchId:        batch.GetBatchId(),
		Region:         h.cfg.Region,
		ProbeVersion:   h.cfg.Version,
		Health:         health,
		ProbeColdStart: coldStart,
		Results:        results,
	})
	if err != nil {
		return http.StatusInternalServerError, nil
	}
	return http.StatusOK, out
}

func (h *Handler) run(ctx context.Context, req *kapb.CheckRequest) *kapb.CheckResult {
	started := h.cfg.Now()
	var res *kapb.CheckResult
	switch req.GetSpec().GetType() {
	case kapb.CheckSpec_TYPE_HTTP:
		res = checks.HTTP(ctx, req.GetSpec(), h.cfg.Checks)
	case kapb.CheckSpec_TYPE_TCP:
		res = checks.TCP(ctx, req.GetSpec(), h.cfg.Checks)
	case kapb.CheckSpec_TYPE_TLS:
		res = checks.TLS(ctx, req.GetSpec(), h.cfg.Checks)
	default:
		res = &kapb.CheckResult{ErrorClass: checks.UnknownError, ErrorDetail: "unsupported check type " + req.GetSpec().GetType().String()}
	}
	return h.fill(req, started, res)
}

func (h *Handler) fill(req *kapb.CheckRequest, started time.Time, res *kapb.CheckResult) *kapb.CheckResult {
	res.RoundId = req.GetRoundId()
	res.MonitorId = req.GetMonitorId()
	res.Region = req.GetRegion()
	res.ScheduledAtMs = req.GetScheduledAtMs()
	res.ProbeId = h.cfg.ProbeID
	res.ProbeVersion = h.cfg.Version
	res.StartedAtMs = started.UnixMilli()
	return res
}

// canaryHealth is HEALTHY with no canaries or when any canary answers 200–399.
func (h *Handler) canaryHealth(ctx context.Context) kapb.ProbeHealth {
	if len(h.cfg.Canaries) == 0 {
		return kapb.ProbeHealth_PROBE_HEALTH_HEALTHY
	}
	okCh := make(chan bool, len(h.cfg.Canaries))
	for _, u := range h.cfg.Canaries {
		go func() {
			spec := &kapb.CheckSpec{
				Type: kapb.CheckSpec_TYPE_HTTP, Target: u, Method: "GET",
				TimeoutMs:    int32(canaryTimeout / time.Millisecond),
				ExpectStatus: []*kapb.StatusRange{{From: 200, To: 399}},
			}
			okCh <- checks.HTTP(ctx, spec, h.cfg.Checks).GetOk()
		}()
	}
	health := kapb.ProbeHealth_PROBE_HEALTH_UNHEALTHY
	for range h.cfg.Canaries {
		if <-okCh {
			health = kapb.ProbeHealth_PROBE_HEALTH_HEALTHY
		}
	}
	return health
}

// ServeHTTP accepts POST / with a body of at most 1 MiB.
func (h *Handler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path != "/" {
		http.NotFound(w, r)
		return
	}
	if r.Method != http.MethodPost {
		w.Header().Set("Allow", http.MethodPost)
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, MaxBodyBytes))
	if err != nil {
		var tooBig *http.MaxBytesError
		if errors.As(err, &tooBig) {
			w.WriteHeader(http.StatusRequestEntityTooLarge)
		} else {
			w.WriteHeader(http.StatusBadRequest)
		}
		return
	}
	ctx := WithTraceparent(r.Context(), r.Header.Get("traceparent"))
	status, out := h.Handle(ctx, r.Header.Get(probeauth.HeaderTimestamp), r.Header.Get(probeauth.HeaderSignature), body)
	if status == http.StatusOK {
		w.Header().Set("Content-Type", contentType)
		w.Header().Set("Content-Length", strconv.Itoa(len(out)))
	}
	w.WriteHeader(status)
	_, _ = w.Write(out)
}
