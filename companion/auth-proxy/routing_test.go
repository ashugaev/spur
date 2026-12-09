package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/router-for-me/CLIProxyAPI/v8/sdk/api/handlers/openai"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/cliproxy"
	coreauth "github.com/router-for-me/CLIProxyAPI/v8/sdk/cliproxy/auth"
)

// keyUpstream records which API key each inference request carried and whether the internal
// request header leaked upstream. A key in limited answers 429.
type keyUpstream struct {
	mu      sync.Mutex
	keys    []string
	leaked  int
	limited map[string]bool
}

func (u *keyUpstream) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	_, _ = io.Copy(io.Discard, r.Body)
	key := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
	u.mu.Lock()
	u.keys = append(u.keys, key)
	if r.Header.Get(requestHeader) != "" {
		u.leaked++
	}
	limited := u.limited[key]
	u.mu.Unlock()
	w.Header().Set("X-Codex-Primary-Used-Percent", "42")
	if limited {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusTooManyRequests)
		_, _ = io.WriteString(w, `{"error":{"type":"usage_limit_reached","message":"limit"}}`)
		return
	}
	w.Header().Set("Content-Type", "text/event-stream")
	_, _ = io.WriteString(w, completedSSE)
}

func (u *keyUpstream) last() string {
	u.mu.Lock()
	defer u.mu.Unlock()
	if len(u.keys) == 0 {
		return ""
	}
	return u.keys[len(u.keys)-1]
}

// The router stays the request selector once the service watcher applies its config, at start and on
// a reload that changes the SDK routing strategy: pins hold, an auto session leaves a cooled account,
// and the internal request header never reaches the provider.
func TestRouterSelectsAfterConfigApply(t *testing.T) {
	up := &keyUpstream{limited: map[string]bool{}}
	upstream := httptest.NewServer(up)
	defer upstream.Close()
	rf := startRoutingFixture(t, upstream.URL, nil)
	dir, keys, send := rf.dir, routingKeys, func(session string) *http.Response { return rf.send(t, session, false) }
	assertPins := func(stage string) {
		t.Helper()
		// Repeats defeat a rotation that alternates in step with the sessions.
		for _, session := range []string{"pin-a", "pin-a", "pin-b", "pin-b", "pin-a", "pin-b"} {
			send(session)
			if got := up.last(); got != keys["key-"+strings.TrimPrefix(session, "pin-")] {
				t.Fatalf("%s: %s reached the provider with another account's key", stage, session)
			}
		}
	}
	assertPins("after start")

	// A reload that changes the SDK routing strategy makes the SDK install its own selector again.
	cfgPath := filepath.Join(dir, "auth-proxy-sdk.yaml")
	raw, err := os.ReadFile(cfgPath)
	if err != nil {
		t.Fatal(err)
	}
	reloaded := string(raw)
	for from, to := range map[string]string{"passthrough-headers: true\n": "passthrough-headers: false\n", "routing: {}\n": "routing:\n    strategy: fill-first\n"} {
		if !strings.Contains(reloaded, from) {
			t.Fatalf("config fixture lacks %q", from)
		}
		reloaded = strings.Replace(reloaded, from, to, 1)
	}
	if err = os.WriteFile(cfgPath, []byte(reloaded), 0o600); err != nil {
		t.Fatal(err)
	}
	// The SDK applies routing before server options; a response without passthrough headers shows
	// the reload reached the server.
	waitFor(t, "config reload", func() bool { return send("pin-a").Header.Get("X-Codex-Primary-Used-Percent") == "" })
	assertPins("after reload")

	// An auto session whose account hits its quota retries on the other one, and stays there.
	up.mu.Lock()
	up.limited[keys["key-a"]] = true
	sent := len(up.keys)
	up.mu.Unlock()
	if resp := send("auto"); resp.StatusCode != http.StatusOK {
		t.Fatalf("auto session did not rotate within the request (status %d)", resp.StatusCode)
	}
	up.mu.Lock()
	tried := append([]string(nil), up.keys[sent:]...)
	up.mu.Unlock()
	if len(tried) != 2 || tried[0] != keys["key-a"] || tried[1] != keys["key-b"] {
		t.Fatalf("auto session tried %d upstream requests, want its default then the other account", len(tried))
	}
	for i := 0; i < 3; i++ {
		if resp := send("auto"); resp.StatusCode != http.StatusOK || up.last() != keys["key-b"] {
			t.Fatalf("auto session returned to the cooled account (status %d)", resp.StatusCode)
		}
	}
	up.mu.Lock()
	defer up.mu.Unlock()
	if up.leaked != 0 {
		t.Fatalf("%d requests carried %s upstream", up.leaked, requestHeader)
	}
}

var routingKeys = map[string]string{"key-a": strings.Repeat("alpha", 5), "key-b": strings.Repeat("bravo", 5)}

// routingFixture is a companion with two ready Codex API-key accounts whose provider is at
// upstreamURL, and sessions pin-a, pin-b and auto.
type routingFixture struct {
	f      *companionFixture
	dir    string
	model  string
	tokens map[string]string
}

func startRoutingFixture(t *testing.T, upstreamURL string, transport http.RoundTripper) *routingFixture {
	t.Helper()
	keys := routingKeys
	registry := cliproxy.GlobalModelRegistry()
	for id := range keys {
		registry.UnregisterClient(authFileID(id))
		t.Cleanup(func() { registry.UnregisterClient(authFileID(id)) })
	}
	dir := seedVerified(t, t.TempDir(), "key-a", "key-b")
	f := startCompanionFixtureWith(t, dir, transport)
	if result := f.request(t, `{"id":1,"method":"configure","params":{"accounts":[{"id":"key-a","provider":"codex","createdAt":"2026-01-01T00:00:00Z"},{"id":"key-b","provider":"codex","createdAt":"2026-01-02T00:00:00Z"}],"pools":[{"provider":"codex","defaultAccountId":"key-a","autoRotate":true,"defaultGeneration":1}],"policy":{"cooldownMinutes":60,"maxRotationsPerEpisode":1}}}`); !result.OK {
		t.Fatalf("configure: %+v", result.Error)
	}
	store := tokenStore(dir)
	for id, key := range keys {
		record := buildAPIKeyRecord(id, codex, key)
		record.Metadata["base_url"] = upstreamURL
		record.Attributes = nil
		if _, err := store.Save(context.Background(), record); err != nil {
			t.Fatal(err)
		}
	}
	polls := 100
	waitFor(t, "accounts ready", func() bool {
		polls++
		statuses := accountStatuses(t, f, polls)
		return statuses["key-a"].Status == "ready" && statuses["key-b"].Status == "ready" &&
			len(registry.GetModelsForClient(authFileID("key-a"))) > 0 && len(registry.GetModelsForClient(authFileID("key-b"))) > 0
	})
	model := registry.GetModelsForClient(authFileID("key-a"))[0].ID
	tokens := map[string]string{}
	for i, s := range []struct{ id, account string }{{"pin-a", `"key-a"`}, {"pin-b", `"key-b"`}, {"auto", "null"}} {
		reg := f.request(t, fmt.Sprintf(`{"id":%d,"method":"registerSession","params":{"sessionId":"%s","provider":"codex","accountId":%s}}`, 10+i, s.id, s.account))
		if !reg.OK {
			t.Fatalf("register %s: %+v", s.id, reg.Error)
		}
		var registered registration
		if err := json.Unmarshal(reg.Result, &registered); err != nil {
			t.Fatal(err)
		}
		tokens[s.id] = registered.Token
	}
	return &routingFixture{f: f, dir: dir, model: model, tokens: tokens}
}

// send posts one /v1/responses request for session and drains the response.
func (rf *routingFixture) send(t *testing.T, session string, stream bool) *http.Response {
	t.Helper()
	body := fmt.Sprintf(`{"model":%q,"input":"hi","stream":%t}`, rf.model, stream)
	req, _ := http.NewRequest(http.MethodPost, rf.f.endpoint+"/v1/responses", bytes.NewReader([]byte(body)))
	req.Header.Set("Authorization", "Bearer "+rf.tokens[session])
	req.Header.Set("Content-Type", "application/json")
	resp, err := (&http.Client{Timeout: 10 * time.Second}).Do(req)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = io.Copy(io.Discard, resp.Body)
	_ = resp.Body.Close()
	return resp
}

// swapUpstream answers every provider request through keyUpstream and captures the service's manager
// from the request context. An armed key's next request makes the service install the selector a
// fill-first routing reload installs, mid-request, and fails, so the SDK picks the request's next
// account through that selector.
type swapUpstream struct {
	up      *keyUpstream
	mu      sync.Mutex
	armed   string
	manager *coreauth.Manager
}

func (s *swapUpstream) arm(key string) {
	s.mu.Lock()
	s.armed = key
	s.mu.Unlock()
}

func (s *swapUpstream) service() *coreauth.Manager {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.manager
}

func (s *swapUpstream) RoundTrip(r *http.Request) (*http.Response, error) {
	h, ok := r.Context().Value("handler").(*openai.OpenAIResponsesAPIHandler)
	if !ok {
		return nil, errors.New("request context carries no responses handler")
	}
	key := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
	s.mu.Lock()
	s.manager = h.AuthManager
	swap := s.armed != "" && s.armed == key
	if swap {
		s.armed = ""
	}
	s.mu.Unlock()
	if swap {
		h.AuthManager.SetSelector(&coreauth.FillFirstSelector{})
		s.up.mu.Lock()
		s.up.keys = append(s.up.keys, key)
		s.up.mu.Unlock()
		return &http.Response{StatusCode: http.StatusInternalServerError, Header: http.Header{"Content-Type": {"application/json"}}, Body: io.NopCloser(strings.NewReader(`{"error":{"message":"upstream failed"}}`)), Request: r}, nil
	}
	rec := httptest.NewRecorder()
	s.up.ServeHTTP(rec, r)
	return rec.Result(), nil
}

// A selector the service installs between admission and pick never routes the request: the attempt
// it picks is refused before it leaves the process, so no other account's credential and no internal
// header reach the provider, and the next admission takes the selector slot back.
func TestForeignSelectorPickNeverReachesProvider(t *testing.T) {
	up := &keyUpstream{limited: map[string]bool{}}
	swap := &swapUpstream{up: up}
	rf := startRoutingFixture(t, "http://provider.invalid", swap)
	reached := func() []string {
		up.mu.Lock()
		defer up.mu.Unlock()
		return append([]string(nil), up.keys...)
	}
	if resp := rf.send(t, "pin-a", false); resp.StatusCode != http.StatusOK {
		t.Fatalf("warm-up request failed (status %d)", resp.StatusCode)
	}
	manager := swap.service()

	// First pick: the swap lands after admission, while the handler still waits for the body.
	conn, err := net.Dial("tcp", strings.TrimPrefix(rf.f.endpoint, "http://"))
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(10 * time.Second))
	body := fmt.Sprintf(`{"model":%q,"input":"hi"}`, rf.model)
	manager.SetSelector(&coreauth.FillFirstSelector{})
	before := len(reached())
	if _, err = fmt.Fprintf(conn, "POST /v1/responses HTTP/1.1\r\nHost: proxy\r\nAuthorization: Bearer %s\r\nContent-Type: application/json\r\nContent-Length: %d\r\n\r\n", rf.tokens["pin-b"], len(body)); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "admission", func() bool { _, ok := manager.Selector().(*router); return ok })
	manager.SetSelector(&coreauth.FillFirstSelector{})
	if _, err = io.WriteString(conn, body); err != nil {
		t.Fatal(err)
	}
	resp, err := http.ReadResponse(bufio.NewReader(conn), nil)
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	up.mu.Lock()
	leaked := up.leaked
	up.mu.Unlock()
	if got := reached()[before:]; len(got) != 0 || leaked != 0 || resp.StatusCode == http.StatusOK {
		t.Fatalf("first pick by the swapped-in selector reached the provider %d times, %d with %s (status %d)", len(got), leaked, requestHeader, resp.StatusCode)
	}

	// Retry: the router picks the first attempt, which fails; the swapped-in selector picks the next.
	for _, window := range []struct {
		session, own string
		stream       bool
	}{{"pin-b", "key-b", false}, {"pin-a", "key-a", true}} {
		before := len(reached())
		swap.arm(routingKeys[window.own])
		resp := rf.send(t, window.session, window.stream)
		if got := reached()[before:]; len(got) != 1 || got[0] != routingKeys[window.own] {
			t.Fatalf("%s (stream %t): provider saw %d requests, want only its own account's (status %d)", window.session, window.stream, len(got), resp.StatusCode)
		}
		if resp.StatusCode == http.StatusOK {
			t.Fatalf("%s (stream %t): request succeeded without reaching the provider again", window.session, window.stream)
		}
	}
	rf.send(t, "auto", false)
	if _, ok := manager.Selector().(*router); !ok {
		t.Fatalf("admission left the selector slot to %T", manager.Selector())
	}
	up.mu.Lock()
	defer up.mu.Unlock()
	if up.leaked != 0 {
		t.Fatalf("%d requests carried %s upstream", up.leaked, requestHeader)
	}
}
