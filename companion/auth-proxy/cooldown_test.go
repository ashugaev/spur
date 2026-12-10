package main

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	coreauth "github.com/router-for-me/CLIProxyAPI/v8/sdk/cliproxy/auth"
)

func quotaRefusal(t *testing.T, r *router, session, account string) {
	t.Helper()
	opts := testAdmission(t, r, session)
	r.mu.Lock()
	r.requests[session].LastAccount = account
	r.mu.Unlock()
	r.OnResult(context.Background(), coreauth.Result{AuthID: authFileID(account), Options: opts, Error: &coreauth.Error{HTTPStatus: 429}})
}

func controlFor(r *router) (*control, *strings.Builder) {
	store := tokenStore(r.dir)
	out := &strings.Builder{}
	return &control{out: out, router: r, logins: &loginManager{manager: coreauth.NewManager(store, nil, nil), store: store, attempts: map[string]*loginAttempt{}}}, out
}

func TestClearCooldownNeedsReadAfterLastRefusal(t *testing.T) {
	r := testRouter(t)
	pin := "account-a"
	if _, err := r.register("session-a", codex, &pin, false); err != nil {
		t.Fatal(err)
	}
	before := time.Now()
	quotaRefusal(t, r, "session-a", "account-a")
	if cleared, active, err := r.clearCooldown("account-a", &before); err != nil || cleared || !active {
		t.Fatalf("read older than refusal cleared: cleared=%v active=%v err=%v", cleared, active, err)
	}
	after := time.Now().Add(time.Millisecond)
	if cleared, active, err := r.clearCooldown("account-a", &after); err != nil || !cleared || active {
		t.Fatalf("fresh read did not clear: cleared=%v active=%v err=%v", cleared, active, err)
	}
	if cleared, active, _ := r.clearCooldown("account-a", &after); cleared || active {
		t.Fatal("inactive cooldown reported cleared or active")
	}
	time.Sleep(5 * time.Millisecond)
	quotaRefusal(t, r, "session-a", "account-a")
	if cleared, active, err := r.clearCooldown("account-a", &after); err != nil || cleared || !active {
		t.Fatal("refusal after the clear did not re-arm the cooldown")
	}
	if cleared, _, err := r.clearCooldown("account-a", nil); err != nil || !cleared {
		t.Fatal("unconditional clear refused")
	}
	if _, _, err := r.clearCooldown("missing", nil); err == nil {
		t.Fatal("unknown account accepted")
	}
}

func TestSharedQuotaPolicyPreservesOtherSDKRestrictions(t *testing.T) {
	r := testRouter(t)
	manager := coreauth.NewManager(nil, r, r)
	manager.SetResultPolicy(coreauth.ResultPolicyFunc(applySharedQuotaPolicy))
	ctx := context.Background()
	id := authFileID("account-a")
	if _, err := manager.Register(ctx, &coreauth.Auth{ID: id, Provider: string(codex), Status: coreauth.StatusActive}); err != nil {
		t.Fatal(err)
	}
	manager.MarkResult(ctx, coreauth.Result{
		AuthID: id, Provider: string(codex), Model: "restricted-model",
		Error: &coreauth.Error{HTTPStatus: http.StatusForbidden},
	})
	retry := time.Hour
	manager.MarkResult(ctx, coreauth.Result{
		AuthID: id, Provider: string(codex), Model: "busy-model", RetryAfter: &retry,
		Error: &coreauth.Error{HTTPStatus: http.StatusTooManyRequests, Code: coreauth.ErrorCodeTransientRateLimit},
	})
	if !r.state.Cooldowns["account-a"].IsZero() {
		t.Fatal("unrelated SDK errors activated shared quota")
	}
	for _, credentialScope := range []bool{false, true} {
		quotaErr := &coreauth.Error{HTTPStatus: http.StatusTooManyRequests, Code: "fixture_quota"}
		manager.MarkResult(ctx, coreauth.Result{
			AuthID: id, Provider: string(codex), Model: "quota-model",
			CredentialScope: credentialScope, RetryAfter: &retry, Error: quotaErr,
		})
		if quotaErr.Code != "fixture_quota" || !r.state.Cooldowns["account-a"].After(time.Now()) {
			t.Fatalf("shared quota was lost or mutated: %+v", quotaErr)
		}
		if cleared, _, err := r.clearCooldown("account-a", nil); err != nil || !cleared {
			t.Fatalf("clear shared quota: %v, %v", cleared, err)
		}
		auth, ok := manager.GetByID(id)
		if !ok || auth.Quota.Exceeded || auth.ModelStates["quota-model"] != nil {
			t.Fatalf("SDK retained shared quota for credentialScope=%v", credentialScope)
		}
		for _, model := range []string{"restricted-model", "busy-model"} {
			state := auth.ModelStates[model]
			if state == nil || !state.Unavailable || !state.NextRetryAfter.After(time.Now()) {
				t.Fatalf("SDK restriction on %s was lost: %+v", model, state)
			}
		}
	}
}

func TestCooldownSinceSeededAtStartForPersistedCooldown(t *testing.T) {
	r := testRouter(t)
	r.mu.Lock()
	r.state.Cooldowns["account-a"] = time.Now().Add(time.Hour)
	if err := r.persistLocked(); err != nil {
		t.Fatal(err)
	}
	r.mu.Unlock()
	dir := r.dir
	r.close()
	beforeStart := time.Now()
	restored, err := openRouter(dir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(restored.close)
	restored.readyAccount = r.readyAccount
	if err = restored.configure([]accountInput{r.accounts["account-a"], r.accounts["account-b"]}, []poolInput{r.pools[codex]}, r.policy); err != nil {
		t.Fatal(err)
	}
	early := beforeStart.Add(-time.Second)
	if cleared, active, _ := restored.clearCooldown("account-a", &early); cleared || !active {
		t.Fatal("read from before companion start cleared a persisted cooldown")
	}
	c, out := controlFor(restored)
	c.handle(context.Background(), controlRequest{ID: 1, Method: "getState", Params: json.RawMessage("{}")})
	var response struct {
		Result stateSummary `json:"result"`
	}
	if err := json.Unmarshal([]byte(out.String()), &response); err != nil {
		t.Fatal(err)
	}
	for _, a := range response.Result.Accounts {
		if a.ID != "account-a" {
			if a.CooldownSince != "" {
				t.Fatalf("cooldownSince without cooldown: %+v", a)
			}
			continue
		}
		since, err := time.Parse(time.RFC3339Nano, a.CooldownSince)
		if err != nil || since.Before(beforeStart) {
			t.Fatalf("cooldownSince not seeded to start: %q", a.CooldownSince)
		}
	}
	late := time.Now().Add(time.Millisecond)
	if cleared, _, _ := restored.clearCooldown("account-a", &late); !cleared {
		t.Fatal("read after companion start did not clear")
	}
}

func TestCooldownErrorCodesAccountCooldown(t *testing.T) {
	r := testRouter(t)
	pin := "account-a"
	r.state.Cooldowns["account-a"] = time.Now().Add(time.Hour)
	c, out := controlFor(r)
	params, _ := json.Marshal(registerParams{SessionID: "pinned", Provider: codex, AccountID: &pin})
	c.handle(context.Background(), controlRequest{ID: 1, Method: "registerSession", Params: params})
	var response controlResponse
	if err := json.Unmarshal([]byte(out.String()), &response); err != nil {
		t.Fatal(err)
	}
	if response.Error == nil || response.Error.Code != "account_cooldown" || response.Error.Message != "account quota exhausted; rotation unavailable" {
		t.Fatalf("cooldown refusal: %+v", response.Error)
	}
	out.Reset()
	params, _ = json.Marshal(registerParams{SessionID: "pinned", Provider: claude, AccountID: &pin})
	c.handle(context.Background(), controlRequest{ID: 2, Method: "registerSession", Params: params})
	if err := json.Unmarshal([]byte(out.String()), &response); err != nil {
		t.Fatal(err)
	}
	if response.Error == nil || response.Error.Code != "auth_unavailable" {
		t.Fatalf("other refusal code: %+v", response.Error)
	}
	out.Reset()
	c.handle(context.Background(), controlRequest{ID: 3, Method: "clearCooldown", Params: json.RawMessage(`{"accountId":"account-a","observedAt":null,"extra":1}`)})
	if err := json.Unmarshal([]byte(out.String()), &response); err != nil || response.Error == nil {
		t.Fatal("unknown clearCooldown field accepted")
	}
	out.Reset()
	c.handle(context.Background(), controlRequest{ID: 4, Method: "clearCooldown", Params: json.RawMessage(`{"accountId":"account-a","observedAt":null}`)})
	var cleared struct {
		OK     bool                `json:"ok"`
		Result clearCooldownResult `json:"result"`
	}
	if err := json.Unmarshal([]byte(out.String()), &cleared); err != nil || !cleared.OK || !cleared.Result.Cleared || cleared.Result.Active {
		t.Fatalf("clearCooldown wire: %s", out.String())
	}
}

func TestAllCooledAutoPoolIsTypedRefusal(t *testing.T) {
	r := testRouter(t)
	pool := r.pools[codex]
	pool.DefaultAccountID = nil
	if err := r.configure([]accountInput{r.accounts["account-a"], r.accounts["account-b"]}, []poolInput{pool}, r.policy); err != nil {
		t.Fatal(err)
	}
	r.state.Cooldowns["account-a"] = time.Now().Add(2 * time.Hour)
	r.state.Cooldowns["account-b"] = time.Now().Add(time.Hour)
	_, err := r.register("session-a", codex, nil, false)
	var cooldown cooldownError
	if !errors.As(err, &cooldown) || err.Error() != "no account is ready outside the shared cooldown" {
		t.Fatalf("all-cooled refusal: %v", err)
	}
	reg, err := r.bind("session-a", codex, nil, false, true, nil)
	if err != nil || reg.EffectiveAccountID != "account-b" {
		t.Fatalf("force did not pick earliest expiry: %+v %v", reg.sessionSummary, err)
	}
	if r.state.Cooldowns["account-b"].After(time.Now()) || !r.state.Cooldowns["account-a"].After(time.Now()) {
		t.Fatal("force cleared the wrong cooldown")
	}
	r.readyAccount = func(string, provider) bool { return false }
	if _, err := r.bind("session-b", codex, nil, false, true, nil); err == nil || errors.As(err, &cooldown) {
		t.Fatalf("all-unready pool: %v", err)
	}
}

func TestRegisterForceTargets(t *testing.T) {
	r := testRouter(t)
	pin := "account-b"
	r.state.Cooldowns["account-b"] = time.Now().Add(time.Hour)
	if _, err := r.bind("pinned", codex, &pin, false, false, nil); err == nil {
		t.Fatal("cooled pin accepted without force")
	}
	if reg, err := r.bind("pinned", codex, &pin, false, true, nil); err != nil || reg.EffectiveAccountID != "account-b" || r.state.Cooldowns["account-b"].After(time.Now()) {
		t.Fatalf("forced pin: %+v %v", reg.sessionSummary, err)
	}

	r = testRouter(t)
	pool := r.pools[codex]
	pool.AutoRotate = false
	if err := r.configure([]accountInput{r.accounts["account-a"], r.accounts["account-b"], r.accounts["account-c"]}, []poolInput{pool}, r.policy); err != nil {
		t.Fatal(err)
	}
	r.state.Cooldowns["account-a"] = time.Now().Add(2 * time.Hour)
	r.state.Cooldowns["account-b"] = time.Now().Add(time.Hour)
	if reg, err := r.bind("auto", codex, nil, false, true, nil); err != nil || reg.EffectiveAccountID != "account-a" {
		t.Fatalf("autoRotate off did not force pool default: %+v %v", reg.sessionSummary, err)
	}

	r = testRouter(t)
	other := "account-c"
	if _, err := r.register("other", codex, &other, false); err != nil {
		t.Fatal(err)
	}
	if _, err := r.register("auto-other", codex, nil, false); err != nil {
		t.Fatal(err)
	}
	bindings := map[string]string{}
	for id, b := range r.state.Sessions {
		bindings[id] = b.Session.EffectiveAccountID
	}
	r.state.Cooldowns["account-a"] = time.Now().Add(3 * time.Hour)
	r.state.Cooldowns["account-b"] = time.Now().Add(time.Hour)
	if reg, err := r.bind("auto", codex, nil, false, true, nil); err != nil || reg.EffectiveAccountID != "account-a" {
		t.Fatalf("autoRotate on did not force the default with a ready alternate: %+v %v", reg.sessionSummary, err)
	}
	if !r.state.Cooldowns["account-a"].IsZero() || !r.state.Cooldowns["account-b"].After(time.Now()) {
		t.Fatalf("forced register touched the wrong cooldown: %v", r.state.Cooldowns)
	}
	for id, account := range bindings {
		if r.state.Sessions[id].Session.EffectiveAccountID != account {
			t.Fatalf("forced register rewrote %s", id)
		}
	}
	if len(r.rotations) != 0 {
		t.Fatalf("forced register emitted %d rotation events", len(r.rotations))
	}

	r = testRouter(t)
	r.readyAccount = func(id string, p provider) bool { return id != "account-a" }
	pin = "account-a"
	if _, err := r.bind("unready", codex, &pin, false, true, nil); err == nil || err.Error() != "selected account requires sign in" {
		t.Fatalf("sign-in error forced: %v", err)
	}
}

func TestRegisterQuotaPreference(t *testing.T) {
	r := testRouter(t)
	preference := &quotaPreference{ExhaustedDefaultID: "account-a", EligibleAccountIDs: []string{"account-b", "missing"}}
	assertBinding := func(sessionID string, pin *string, preferred *quotaPreference, want string) {
		t.Helper()
		reg, err := r.bind(sessionID, codex, pin, false, false, preferred)
		if err != nil || reg.EffectiveAccountID != want {
			t.Fatalf("%s binding = %+v, %v, want %s", sessionID, reg.sessionSummary, err, want)
		}
		if pin == nil && (reg.Mode != "auto" || reg.AccountID != nil) {
			t.Fatalf("%s was pinned by quota preference: %+v", sessionID, reg.sessionSummary)
		}
	}
	pin := "account-a"
	assertBinding("new-auto", nil, preference, "account-b")
	assertBinding("another-auto", nil, nil, "account-a")
	assertBinding("another-auto", nil, preference, "account-a")
	assertBinding("pinned", &pin, preference, "account-a")
	r.state.Cooldowns["account-b"] = time.Now().Add(time.Hour)
	assertBinding("preferred-cooled", nil, preference, "account-a")

	// The preference must still refer to the configured default at binding time.
	pool := r.pools[codex]
	newDefault := "account-c"
	pool.DefaultAccountID = &newDefault
	pool.DefaultGeneration++
	accounts := []accountInput{r.accounts["account-a"], r.accounts["account-b"], r.accounts["account-c"]}
	if err := r.configure(accounts, []poolInput{pool}, r.policy); err != nil {
		t.Fatal(err)
	}
	delete(r.state.Cooldowns, "account-b")
	assertBinding("changed-default", nil, preference, newDefault)

	pool.AutoRotate = false
	if err := r.configure(accounts, []poolInput{pool}, r.policy); err != nil {
		t.Fatal(err)
	}
	preference.ExhaustedDefaultID = newDefault
	assertBinding("rotation-disabled", nil, preference, newDefault)
}

func TestCooldownBlockedEventOncePerMinute(t *testing.T) {
	r := testRouter(t)
	pin := "account-a"
	reg, err := r.register("pinned", codex, &pin, false)
	if err != nil {
		t.Fatal(err)
	}
	r.state.Cooldowns["account-a"] = time.Now().Add(time.Hour)
	gin.SetMode(gin.ReleaseMode)
	engine := gin.New()
	engine.Use(r.middleware("probe"))
	engine.POST("/v1/responses", func(c *gin.Context) { c.Status(http.StatusOK) })
	server := httptest.NewServer(engine)
	defer server.Close()
	for range 3 {
		req, _ := http.NewRequest(http.MethodPost, server.URL+"/v1/responses", nil)
		req.Header.Set("Authorization", "Bearer "+reg.Token)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusTooManyRequests {
			t.Fatalf("status %d", resp.StatusCode)
		}
	}
	if len(r.blocked) != 1 {
		t.Fatalf("cooldownBlocked events: %d", len(r.blocked))
	}
	if got := <-r.blocked; got.Event != "cooldownBlocked" || got.AccountID != "account-a" {
		t.Fatalf("event: %+v", got)
	}
	r.mu.Lock()
	r.blockedAt["account-a"] = time.Now().Add(-cooldownBlockedInterval)
	r.noteCooldownBlockedLocked("account-a")
	r.mu.Unlock()
	if len(r.blocked) != 1 {
		t.Fatal("event not emitted after the interval")
	}
}
