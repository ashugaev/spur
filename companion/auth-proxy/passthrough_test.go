package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/cliproxy"
)

// headerUpstream wraps the provider fake and answers inference requests with rate-limit headers plus
// headers the SDK must strip.
type headerUpstream struct {
	*providerFake
	body string // SSE body; empty makes the proxy answer an empty-stream error
	mu   sync.Mutex
	seen []string
}

func (h *headerUpstream) RoundTrip(r *http.Request) (*http.Response, error) {
	if !strings.Contains(r.URL.Path, "/responses") {
		return h.providerFake.RoundTrip(r)
	}
	h.mu.Lock()
	h.seen = append(h.seen, r.URL.String())
	h.mu.Unlock()
	_, _ = io.Copy(io.Discard, r.Body)
	header := http.Header{
		"Content-Type":                   {"text/event-stream"},
		"X-Codex-Primary-Used-Percent":   {"42"},
		"X-Codex-Secondary-Used-Percent": {"7"},
		"X-Codex-Primary-Reset-At":       {"1893456000"},
		"Set-Cookie":                     {"__cf_bm=secret; Path=/"},
		"Keep-Alive":                     {"timeout=5"},
		"Proxy-Authenticate":             {"Basic"},
		"X-Litellm-Version":              {"gateway"},
	}
	return &http.Response{StatusCode: http.StatusOK, Header: header, Body: io.NopCloser(strings.NewReader(h.body)), Request: r}, nil
}

const completedSSE = "event: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{\"id\":\"resp_1\",\"object\":\"response\",\"status\":\"completed\",\"output\":[]}}\n\n"

// postResponses sends one /v1/responses request through the companion to a ready Codex account.
func postResponses(t *testing.T, up *headerUpstream, stream bool) (*http.Response, []byte) {
	t.Helper()
	dir := t.TempDir()
	f := startCompanionFixtureWith(t, dir, up)
	if result := f.request(t, `{"id":1,"method":"configure","params":{"accounts":[{"id":"acct-import","provider":"codex","createdAt":"2026-01-01T00:00:00Z"}],"pools":[{"provider":"codex","defaultAccountId":"acct-import","autoRotate":false,"defaultGeneration":1}],"policy":{"cooldownMinutes":60,"maxRotationsPerEpisode":1}}}`); !result.OK {
		t.Fatalf("configure: %+v", result.Error)
	}
	writeNativeCodex(t, dir, "acct-import", time.Now().Add(beyondRefreshLead(t, codex)))
	if result := f.request(t, `{"id":2,"method":"importNativeLogin","params":{"accountId":"acct-import","provider":"codex"}}`); !result.OK {
		t.Fatalf("import: %+v", result.Error)
	}
	waitFor(t, "account ready", func() bool {
		return accountStatuses(t, f, int(time.Now().UnixNano()%1_000_000)+100)["acct-import"].Status == "ready"
	})
	reg := f.request(t, `{"id":3,"method":"registerSession","params":{"sessionId":"s-1","provider":"codex","accountId":"acct-import"}}`)
	if !reg.OK {
		t.Fatalf("register: %+v", reg.Error)
	}
	var registered registration
	if err := json.Unmarshal(reg.Result, &registered); err != nil {
		t.Fatal(err)
	}
	payload := `{"model":"gpt-5.6-luna","input":"hi","stream":` + strconv.FormatBool(stream) + `}`
	req, _ := http.NewRequest(http.MethodPost, registered.Endpoint+"/v1/responses", strings.NewReader(payload))
	req.Header.Set("Authorization", "Bearer "+registered.Token)
	req.Header.Set("Content-Type", "application/json")
	resp, err := (&http.Client{Timeout: 10 * time.Second}).Do(req)
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	return resp, body
}

// assertHeaders checks the rate-limit headers pass and the stripped set does not.
func assertHeaders(t *testing.T, resp *http.Response) {
	t.Helper()
	for name, want := range map[string]string{"X-Codex-Primary-Used-Percent": "42", "X-Codex-Secondary-Used-Percent": "7", "X-Codex-Primary-Reset-At": "1893456000"} {
		if got := resp.Header.Get(name); got != want {
			t.Errorf("%s = %q, want %q", name, got, want)
		}
	}
	for _, name := range []string{"Set-Cookie", "Keep-Alive", "Proxy-Authenticate", "X-Litellm-Version"} {
		if got := resp.Header.Values(name); len(got) != 0 {
			t.Errorf("%s leaked downstream: %v", name, got)
		}
	}
}

// The account proxy forwards upstream rate-limit headers to the requesting session and still drops
// cookies, hop-by-hop headers and gateway-prefixed headers.
func TestUpstreamRateLimitHeadersPassThrough(t *testing.T) {
	up := &headerUpstream{providerFake: &providerFake{}, body: completedSSE}
	resp, body := postResponses(t, up, false)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status %d: %s (upstream saw %v)", resp.StatusCode, body, up.seen)
	}
	assertHeaders(t, resp)
}

// An empty upstream stream becomes an SDK error response; the SDK copies upstream headers into it
// unfiltered, so the proxy must strip them there too.
func TestErrorResponseStripsUpstreamHeaders(t *testing.T) {
	up := &headerUpstream{providerFake: &providerFake{}}
	resp, body := postResponses(t, up, true)
	if resp.StatusCode < 400 {
		t.Fatalf("status %d, want an error: %s", resp.StatusCode, body)
	}
	assertHeaders(t, resp)
}

func TestSharedQuotaResetAndForceRestoreRouting(t *testing.T) {
	var mu sync.Mutex
	calls := map[string]int{}
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		mu.Lock()
		calls[r.URL.Path]++
		call := calls[r.URL.Path]
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		if call == 1 || call == 3 {
			w.Header().Set("Retry-After", "3600")
			w.WriteHeader(http.StatusTooManyRequests)
			if r.URL.Path == "/v1/messages" {
				_, _ = io.WriteString(w, `{"type":"error","error":{"type":"rate_limit_error","message":"fixture quota exhausted"}}`)
			} else {
				_, _ = io.WriteString(w, `{"error":{"type":"usage_limit_reached","message":"fixture quota exhausted","resets_in_seconds":3600}}`)
			}
			return
		}
		if r.URL.Path == "/v1/messages" {
			_, _ = io.WriteString(w, `{"id":"msg_fixture","type":"message","role":"assistant","content":[],"stop_reason":"end_turn","usage":{"input_tokens":1,"output_tokens":1}}`)
		} else {
			w.Header().Set("Content-Type", "text/event-stream")
			_, _ = io.WriteString(w, completedSSE)
		}
	}))
	t.Cleanup(upstream.Close)

	registry := cliproxy.GlobalModelRegistry()
	dir := seedVerified(t, t.TempDir(), "key-claude", "key-codex")
	for _, id := range []string{"key-claude", "key-codex"} {
		registry.UnregisterClient(authFileID(id))
		t.Cleanup(func() { registry.UnregisterClient(authFileID(id)) })
	}
	f := startCompanionFixture(t, dir)
	configureAccounts(t, f)
	for _, p := range []provider{claude, codex} {
		id := "key-" + string(p)
		record := buildAPIKeyRecord(id, p, "fixture-key-"+string(p))
		record.Metadata["base_url"] = upstream.URL
		record.Attributes = nil
		if _, err := tokenStore(dir).Save(context.Background(), record); err != nil {
			t.Fatal(err)
		}
	}
	poll := 100
	waitFor(t, "both credentials ready", func() bool {
		poll++
		state := accountStatuses(t, f, poll)
		return state["key-claude"].Status == "ready" && state["key-codex"].Status == "ready"
	})

	for _, tc := range []struct {
		p          provider
		path, body string
	}{
		{claude, "/v1/messages", `{"model":%q,"max_tokens":8,"messages":[{"role":"user","content":"fixture"}]}`},
		{codex, "/v1/responses", `{"model":%q,"input":"fixture"}`},
	} {
		t.Run(string(tc.p), func(t *testing.T) {
			id := "key-" + string(tc.p)
			models := registry.GetModelsForClient(authFileID(id))
			if len(models) == 0 {
				t.Fatal("ready account has no models")
			}
			register := func(session string, force bool) controlResponse {
				t.Helper()
				poll++
				return f.request(t, fmt.Sprintf(`{"id":%d,"method":"registerSession","params":{"sessionId":%q,"provider":%q,"accountId":%q,"force":%t}}`, poll, session, tc.p, id, force))
			}
			post := func(reg controlResponse, wantStatus int, upstreamMarker string) {
				t.Helper()
				if !reg.OK {
					t.Fatalf("register: %+v", reg.Error)
				}
				var binding registration
				if err := json.Unmarshal(reg.Result, &binding); err != nil {
					t.Fatal(err)
				}
				if binding.EffectiveAccountID != id {
					t.Fatalf("account %s, want %s", binding.EffectiveAccountID, id)
				}
				req, err := http.NewRequest(http.MethodPost, f.endpoint+tc.path, strings.NewReader(fmt.Sprintf(tc.body, models[0].ID)))
				if err != nil {
					t.Fatal(err)
				}
				req.Header.Set("Content-Type", "application/json")
				req.Header.Set("Authorization", "Bearer "+binding.Token)
				resp, err := (&http.Client{Timeout: 10 * time.Second}).Do(req)
				if err != nil {
					t.Fatal(err)
				}
				defer resp.Body.Close()
				body, err := io.ReadAll(resp.Body)
				if err != nil || resp.StatusCode != wantStatus || !strings.Contains(string(body), upstreamMarker) {
					t.Fatalf("post status %d, body %q, read %v; want %d with %q", resp.StatusCode, body, err, wantStatus, upstreamMarker)
				}
			}
			clear := func(at time.Time, want clearCooldownResult) {
				t.Helper()
				poll++
				reply := f.request(t, fmt.Sprintf(`{"id":%d,"method":"clearCooldown","params":{"accountId":%q,"observedAt":%q}}`, poll, id, at.Format(time.RFC3339Nano)))
				var got clearCooldownResult
				if err := json.Unmarshal(reply.Result, &got); !reply.OK || err != nil || got != want {
					t.Fatalf("clearCooldown: %+v (decode %v), want %+v", reply, err, want)
				}
			}
			blocked := func() {
				t.Helper()
				if reg := register(id+"-next", false); reg.OK || reg.Error == nil || reg.Error.Code != "account_cooldown" {
					t.Fatalf("ordinary admission did not report cooldown: %+v", reg)
				}
			}
			marker := "resp_1"
			if tc.p == claude {
				marker = "msg_fixture"
			}
			before := time.Now()
			first := register(id+"-first", false)
			post(first, http.StatusTooManyRequests, "fixture quota exhausted")
			blocked()
			post(first, http.StatusTooManyRequests, "")
			select {
			case raw := <-f.messages:
				var event cooldownBlocked
				if err := json.Unmarshal(raw, &event); err != nil || event.Event != "cooldownBlocked" || event.AccountID != id {
					t.Fatalf("cooldownBlocked: %s (%v)", raw, err)
				}
			case <-time.After(5 * time.Second):
				t.Fatal("no cooldownBlocked event")
			}
			clear(before, clearCooldownResult{Active: true})
			clear(time.Now(), clearCooldownResult{Cleared: true})

			restored := register(id+"-next", false)
			post(restored, http.StatusOK, marker)
			post(restored, http.StatusTooManyRequests, "fixture quota exhausted")
			blocked()
			post(register(id+"-next", true), http.StatusOK, marker)
		})
	}
}

// A flush before any write commits the headers; the cookie must not survive it.
func TestStrippingWriterFlushFirst(t *testing.T) {
	gin.SetMode(gin.ReleaseMode)
	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	w := &strippingWriter{ResponseWriter: c.Writer}
	w.Header().Set("Set-Cookie", "__cf_bm=secret")
	w.Header().Set("X-Codex-Primary-Used-Percent", "42")
	w.Flush()
	got := rec.Result().Header
	if got.Get("Set-Cookie") != "" {
		t.Fatalf("Set-Cookie survived Flush: %v", got["Set-Cookie"])
	}
	if got.Get("X-Codex-Primary-Used-Percent") != "42" {
		t.Fatalf("rate-limit header lost: %v", got)
	}
}
