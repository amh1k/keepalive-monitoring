package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func call(t *testing.T, h http.Handler, method, target, body string) *httptest.ResponseRecorder {
	t.Helper()
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(method, target, strings.NewReader(body))
	req.Header.Set("Idempotency-Key", "k1")
	h.ServeHTTP(rec, req)
	return rec
}

func list(t *testing.T, h http.Handler, path string) []Request {
	t.Helper()
	var out []Request
	if err := json.Unmarshal(call(t, h, "GET", "/_requests?path="+path, "").Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	return out
}

func TestRecordsAndFilters(t *testing.T) {
	h := newSink()
	if rec := call(t, h, "POST", "/discord?wait=true", `{"a":1}`); rec.Code != 200 || rec.Body.String() != `{"id":"1"}` {
		t.Fatalf("%d %s", rec.Code, rec.Body)
	}
	call(t, h, "PUT", "/resend/emails", `{}`)
	got := list(t, h, "/discord")
	if len(got) != 1 || got[0].Body != `{"a":1}` || got[0].Query != "wait=true" || got[0].Headers["Idempotency-Key"][0] != "k1" {
		t.Fatalf("%+v", got)
	}
	if len(list(t, h, "")) != 2 {
		t.Fatal("unfiltered list")
	}
	call(t, h, "DELETE", "/_requests", "")
	if len(list(t, h, "")) != 0 {
		t.Fatal("not cleared")
	}
}

func TestFailures(t *testing.T) {
	h := newSink()
	if code := call(t, h, "POST", "/fail/discord", "x").Code; code != 500 {
		t.Fatalf("/fail/: %d", code)
	}
	call(t, h, "POST", "/_fail?path=/discord&on=1", "")
	if code := call(t, h, "POST", "/discord", "x").Code; code != 500 {
		t.Fatalf("toggled: %d", code)
	}
	call(t, h, "POST", "/_fail?path=/discord&on=0", "")
	if code := call(t, h, "POST", "/discord", "x").Code; code != 200 {
		t.Fatalf("restored: %d", code)
	}
	if got := list(t, h, "/discord"); len(got) != 2 || got[0].Status != 500 || got[1].Status != 200 {
		t.Fatalf("%+v", got)
	}
}
