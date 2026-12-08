package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/router-for-me/CLIProxyAPI/v8/sdk/cliproxy"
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
	keys := map[string]string{"key-a": strings.Repeat("alpha", 5), "key-b": strings.Repeat("bravo", 5)}
	up := &keyUpstream{limited: map[string]bool{}}
	upstream := httptest.NewServer(up)
	defer upstream.Close()
	registry := cliproxy.GlobalModelRegistry()
	for id := range keys {
		registry.UnregisterClient(authFileID(id))
		t.Cleanup(func() { registry.UnregisterClient(authFileID(id)) })
	}
	dir := seedVerified(t, t.TempDir(), "key-a", "key-b")
	f := startCompanionFixture(t, dir)
	if result := f.request(t, `{"id":1,"method":"configure","params":{"accounts":[{"id":"key-a","provider":"codex","createdAt":"2026-01-01T00:00:00Z"},{"id":"key-b","provider":"codex","createdAt":"2026-01-02T00:00:00Z"}],"pools":[{"provider":"codex","defaultAccountId":"key-a","autoRotate":true,"defaultGeneration":1}],"policy":{"cooldownMinutes":60,"maxRotationsPerEpisode":1}}}`); !result.OK {
		t.Fatalf("configure: %+v", result.Error)
	}
	store := tokenStore(dir)
	for id, key := range keys {
		record := buildAPIKeyRecord(id, codex, key)
		record.Metadata["base_url"] = upstream.URL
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
	client := &http.Client{Timeout: 10 * time.Second}
	send := func(session string) *http.Response {
		t.Helper()
		req, _ := http.NewRequest(http.MethodPost, f.endpoint+"/v1/responses", bytes.NewReader([]byte(`{"model":"`+model+`","input":"hi"}`)))
		req.Header.Set("Authorization", "Bearer "+tokens[session])
		req.Header.Set("Content-Type", "application/json")
		resp, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		_, _ = io.Copy(io.Discard, resp.Body)
		_ = resp.Body.Close()
		return resp
	}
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
