// Command hooksink is a dev-only receiver that stands in for Discord, Resend and webhook targets in
// the local stack (M4 D68). It records every POST or PUT in memory and answers 200 {"id":"<n>"},
// which Discord (with wait=true) and Resend both accept. Test endpoints:
//
//	GET    /_requests?path=/discord   recorded requests, oldest first (all paths without ?path)
//	DELETE /_requests                 forget everything, failure toggles included
//	POST   /_fail?path=/discord&on=1  make that path answer 500 until on=0
//
// A path starting with /fail/ always answers 500.
package main

import (
	"encoding/json"
	"io"
	"log"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Request is one recorded call.
type Request struct {
	Path    string              `json:"path"`
	Query   string              `json:"query"`
	Method  string              `json:"method"`
	Headers map[string][]string `json:"headers"`
	Body    string              `json:"body"`
	At      time.Time           `json:"at"`
	Status  int                 `json:"status"`
}

type sink struct {
	mu      sync.Mutex
	reqs    []Request
	failing map[string]bool
	next    int
}

func newSink() *sink { return &sink{failing: map[string]bool{}} }

func (s *sink) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	switch {
	case r.URL.Path == "/_requests" && r.Method == http.MethodGet:
		s.list(w, r.URL.Query().Get("path"))
	case r.URL.Path == "/_requests" && r.Method == http.MethodDelete:
		s.mu.Lock()
		s.reqs, s.failing = nil, map[string]bool{}
		s.mu.Unlock()
		w.WriteHeader(http.StatusNoContent)
	case r.URL.Path == "/_fail" && r.Method == http.MethodPost:
		s.mu.Lock()
		s.failing[r.URL.Query().Get("path")] = r.URL.Query().Get("on") == "1"
		s.mu.Unlock()
		w.WriteHeader(http.StatusNoContent)
	case r.URL.Path == "/healthz":
		_, _ = io.WriteString(w, `{"ok":true}`)
	case r.Method == http.MethodPost || r.Method == http.MethodPut:
		s.record(w, r)
	default:
		http.Error(w, `{"error":"not found"}`, http.StatusNotFound)
	}
}

func (s *sink) record(w http.ResponseWriter, r *http.Request) {
	body, _ := io.ReadAll(io.LimitReader(r.Body, 1<<20))
	s.mu.Lock()
	status := http.StatusOK
	if strings.HasPrefix(r.URL.Path, "/fail/") || s.failing[r.URL.Path] {
		status = http.StatusInternalServerError
	}
	s.next++
	id := s.next
	s.reqs = append(s.reqs, Request{
		Path: r.URL.Path, Query: r.URL.RawQuery, Method: r.Method, Headers: r.Header.Clone(),
		Body: string(body), At: time.Now().UTC(), Status: status,
	})
	s.mu.Unlock()
	w.WriteHeader(status)
	if status == http.StatusOK {
		_, _ = io.WriteString(w, `{"id":"`+strconv.Itoa(id)+`"}`)
	} else {
		_, _ = io.WriteString(w, `{"error":"simulated failure"}`)
	}
}

func (s *sink) list(w http.ResponseWriter, path string) {
	s.mu.Lock()
	out := []Request{}
	for _, q := range s.reqs {
		if path == "" || q.Path == path {
			out = append(out, q)
		}
	}
	s.mu.Unlock()
	_ = json.NewEncoder(w).Encode(out)
}

func main() {
	addr := os.Getenv("HOOKSINK_ADDR")
	if addr == "" {
		addr = ":8090"
	}
	srv := &http.Server{Addr: addr, Handler: newSink(), ReadHeaderTimeout: 5 * time.Second}
	log.Printf("hooksink listening on %s", addr)
	log.Fatal(srv.ListenAndServe())
}
