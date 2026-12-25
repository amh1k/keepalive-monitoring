package chaos

import (
	"context"
	"io"
	"log/slog"
	"math/rand/v2"
	"net/http"
	"regexp"
	"sync"
	"time"
)

// RegionHeader names the probe region on every check request.
const RegionHeader = "X-Keepalive-Region"

// Config is the handler's dependencies; zero values get the defaults noted.
type Config struct {
	Modes     ModeSource
	Now       func() time.Time                                 // default time.Now
	Sleep     func(ctx context.Context, d time.Duration) error // default: timer or ctx
	Rand      func() float64                                   // default math/rand/v2
	IdleAfter time.Duration                                    // 60 s
	ColdMin   time.Duration                                    // 2 s
	ColdMax   time.Duration                                    // 4 s
	Log       *slog.Logger
}

var uuidRE = regexp.MustCompile(`^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`)

type handler struct {
	cfg      Config
	idle     *idleTracker
	warnMu   sync.Mutex
	lastWarn time.Time
}

// NewHandler serves GET|HEAD|POST /t/{uuid} (the session's mode), /sleepy/{uuid} (always sleepy)
// and GET /healthz. Everything else is 404. Every response is text/plain, Cache-Control: no-store
// and X-Robots-Tag: noindex. A mode lookup error serves healthy: a Redis problem must never look
// like an outage.
func NewHandler(cfg Config) http.Handler {
	if cfg.Now == nil {
		cfg.Now = time.Now
	}
	if cfg.Sleep == nil {
		cfg.Sleep = sleepCtx
	}
	if cfg.Rand == nil {
		cfg.Rand = rand.Float64
	}
	if cfg.IdleAfter == 0 {
		cfg.IdleAfter = 60 * time.Second
	}
	if cfg.ColdMin == 0 {
		cfg.ColdMin = 2 * time.Second
	}
	if cfg.ColdMax == 0 {
		cfg.ColdMax = 4 * time.Second
	}
	if cfg.Log == nil {
		cfg.Log = slog.New(slog.NewTextHandler(io.Discard, nil))
	}
	h := &handler{cfg: cfg, idle: newIdleTracker(maxTracked)}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) { reply(w, http.StatusOK, "ok\n") })
	for _, m := range []string{"GET", "HEAD", "POST"} {
		mux.HandleFunc(m+" /t/{id}", h.session)
		mux.HandleFunc(m+" /sleepy/{id}", h.sleepy)
	}
	mux.HandleFunc("/", func(w http.ResponseWriter, _ *http.Request) { reply(w, http.StatusNotFound, "not found\n") })
	return mux
}

func sleepCtx(ctx context.Context, d time.Duration) error {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-t.C:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func reply(w http.ResponseWriter, status int, body string) {
	hd := w.Header()
	hd.Set("Content-Type", "text/plain; charset=utf-8")
	hd.Set("Cache-Control", "no-store")
	hd.Set("X-Robots-Tag", "noindex")
	w.WriteHeader(status)
	_, _ = io.WriteString(w, body)
}

func (h *handler) session(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if !uuidRE.MatchString(id) {
		reply(w, http.StatusNotFound, "not found\n")
		return
	}
	m, err := h.cfg.Modes.Mode(r.Context(), id)
	if err != nil {
		h.warn(err)
		m = Mode{Kind: Healthy}
	}
	h.serve(w, r, id, m)
}

func (h *handler) sleepy(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if !uuidRE.MatchString(id) {
		reply(w, http.StatusNotFound, "not found\n")
		return
	}
	h.serve(w, r, id, Mode{Kind: Sleepy})
}

func (h *handler) serve(w http.ResponseWriter, r *http.Request, id string, m Mode) {
	region := r.Header.Get(RegionHeader)
	switch m.Kind {
	case DownAll:
		reply(w, http.StatusServiceUnavailable, "simulated outage\n")
		return
	case DownRegion:
		if region == m.Region {
			reply(w, http.StatusServiceUnavailable, "simulated outage\n")
			return
		}
	case Flaky:
		if FlakyFails(id, region, m.Pct, h.cfg.Now()) {
			reply(w, http.StatusServiceUnavailable, "simulated outage\n")
			return
		}
	case Slow:
		if h.cfg.Sleep(r.Context(), time.Duration(m.DelayMs)*time.Millisecond) != nil {
			return
		}
	case Sleepy:
		if h.idle.touch(id, h.cfg.Now(), h.cfg.IdleAfter) {
			d := h.cfg.ColdMin + time.Duration(h.cfg.Rand()*float64(h.cfg.ColdMax-h.cfg.ColdMin))
			if h.cfg.Sleep(r.Context(), d) != nil {
				return
			}
		}
	}
	reply(w, http.StatusOK, "ok "+m.String()+"\n")
}

// warn logs a mode lookup failure at most once per 10 s.
func (h *handler) warn(err error) {
	h.warnMu.Lock()
	now := h.cfg.Now()
	if !h.lastWarn.IsZero() && now.Sub(h.lastWarn) < 10*time.Second {
		h.warnMu.Unlock()
		return
	}
	h.lastWarn = now
	h.warnMu.Unlock()
	h.cfg.Log.Warn("chaos mode unavailable; serving healthy", "err", err)
}
