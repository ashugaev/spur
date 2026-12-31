---
name: telegram-e2e
description: Live end-to-end test of the Telegram source on a dedicated test bot through an isolated daemon. Use after any change to the Telegram source, agent sends, buttons, reply routing, placeholders, notices, or the Telegram prompt suffix, before close-out.
---

TELEGRAM LIVE E2E

Report each scenario verdict and message ids.
Run every scenario the change touches, 100%; changed behavior missing from SCENARIOS: add scenario, run it. Partial run fails close-out.


COMMAND MENU

  Add slash command: update parser/handler, TELEGRAM_COMMANDS and help in `v2/src/event-sources/telegram.ts` together with startup-menu regression in `v2/test/fast/telegram-source.test.ts`.


NEVER

  - Production bot token. A second getUpdates poller returns 409 and steals live chat bindings.
  - Default-port daemon. Isolated daemon only.
  - Manual getUpdates on the test bot while the isolated daemon polls it.
  - A sidecar start while `v2/src` is newer than `v2/dist`. Compile first; unset `SPUR_BUILD_RESTART`. Build restart requires opt-in and refuses default instance (`v2/bin/restart-daemon-if-running.mjs`).
  - Env values in transcript, PR, or commit. Names only.


INPUTS

  Private repository fixture or operator env, names only. Missing input: stop; never fall back to production bot. Seed contract: docs/commands.md Sidecars.

  TELEGRAM_TEST_BOT_TOKEN      dedicated test bot, admin in the test forum
  TELEGRAM_TEST_CHAT_ID        forum supergroup, topics on
  TELEGRAM_TEST_ALLOWED_USERS  tester user ids
  TELEGRAM_TEST_ALLOWED_CHATS  forum id plus the tester's DM id

  Test bot token 401 on getMe: refresh from BotFather on the owning account into the secrets env file; never the production token.

  User side: an authorized MTProto user client (Telethon) for an allowed user. Needs send, reply-to, inline button click, voice note, and a message read that shows buttons, reply ids, and topic ids.


SETUP

  1. Compile: `env -u SPUR_BUILD_RESTART pnpm --dir v2 build`.
  2. Seed dedicated TEST JSON through stdin once per repository; docs/commands.md Sidecars. Never pass secrets in argv. Existing differing fixture refuses overwrite.
  3. Start `"$SPUR_SESSION_TOOL_DIR/spur-sidecar" --name isolated-ui`; dependency starts daemon, retained fixture attaches current checkout/project. No clone or manual connect. Backend-only `isolated-daemon` lacks voice UI; voice needs configured provider.
  4. Check own isolated `source.started`, no registry/source error or 409. Missing fixture or busy bot: `Telegram NOT_CONNECTED`, source-free daemon; stop test, report blocker, resolve, rerun. Retire only owned poller before another start. Restart complete stand: stop UI, stop daemon, start UI.
  5. Fresh isolated data dir: claude shows a folder-trust dialog for its shepherd dir, and the launch Enter picks "No, exit". Open claude there once by hand and accept.

  Bare `spur` inside a test agent can resolve to the production install. Test prompts tell agents to do the work themselves and spawn nothing. After the run, check production events.jsonl for no spawn or session of the test project.


SCENARIOS

  Each passes within 60s of the user action, with no duplicate prompt in the agent pane.

  1. Agent send: request Telegram buttons X/Y. Forum answer starts with body, keyboard renders, topic title precedes session id. Later answers omit session label; forum binding confirmations omit identity.
  2. Click: keyboard turns "Sending: X…" then single "Selected: X" button, message text unchanged, toast "Sent: X", agent answers. Then agent sends buttons X/Y, a buttonless reply, buttons Z/W; click X on the first message: delivered, Z/W stay live.
  3. Topic reply: reply-to agent message; placeholder "Received. <label> is thinking..." becomes answer.
  4. DM spawn: unbound autoSpawn or `/spawn` wizard creates canonical topic before launch; DM acknowledgment links it. Second agent owns separate topic; body/buttons/attention stay there.
  5. Legacy DM/group-main/foreign-topic text/reply/buttons: migrate and redirect without delivery/consent decision. Preserve other owners; exact-topic continuation succeeds. Legacy General/DM binding: stop isolated daemon, add `{chatId, sessionId}` entries without `messageThreadId` (forum id; tester DM id) to `<dataDir>/source-state/telegram/<project>/<source>.json` `bindings`, start daemon, send there.
  6. Voice: legacy input redirects before download/transcription/echo; canonical input delivers. DM wizard/autoSpawn receives task without transcript echo; changed wizard/ownership aborts stale intake. Method: own `isolated-ui`, `openai_compatible` `whisper-1` (docs/voice.md); copy key into isolated env file without printing it; voice notes from TTS audio converted to OGG/Opus.
  7. No forum: spawn/manual operations work; reply unavailable, notices/buttons/typing silent. `source info` returns `source:null` without allocation. Legacy inspection/typing never allocates; typing requires existing canonical assignment.
  8. Paused: `pause` an agent, reply-to its message: placeholder "Received. <label> is thinking...", message stays queued, no "not active". `spur restore` the agent: queued message delivered, placeholder edited to answer. A session `dropsQueuedSend` (`v2/src/triggers.ts`) drops gets "<label> is not active. Message not delivered." instead.
  9. Complete/kill: delete owned topics, clear routing/offers, report General outcome; no DM farewell. Preserve other owners; empty repeat sends/deletes nothing; late settlement never recreates topic.
  10. Command menu: after final-build source start/restart, compare dedicated TEST `getMyCommands` with TELEGRAM_COMMANDS; verify `getChatMenuButton` commands type. Record build/start identity; report overrides without deleting scopes.
  11. Failure: rejected create blocks launch/content fallback; ambiguous create never retried. Failed delete/send preserves terminal state, reports/logs outcome within `v2/src/telegram-source-state.ts` bounds. Method: tester account (forum creator) revokes test bot admin right "Manage topics", runs DM spawn and CLI `source reply`; revokes "Delete messages", kills an agent. Record original rights first; restore them exactly after.
  12. Images: forum agent runs `spur source reply` with 2 `--image` PNGs and 2 buttons. MTProto read: album in the session topic, never General; album ids below text id; keyboard on text. Reply-to in the topic, agent answers with 1 image: placeholder deleted, photo then text in that topic. Record message ids.
  13. Question: agent runs `"$SPUR_STATUS_COMMAND" needs_input --revision <rev> --question "Deploy?" --option Yes --option No --image <png> --question "Targets?" --multi --option web --option cli --question "Notes?"`. Photo, then "Question 1/3" text with Yes/No buttons; only the current question posts. Click: keyboard "Selected: Yes", "Question 2/3" posts with numbered options and no buttons; spent click alerts "This choice is no longer active.". Typed "1,2" answers Q2 and posts Q3; typed reply-to an older question's message gets "Answer Question 3/3", nothing recorded. Typed answer to a question with buttons removes its keyboard. Last answer: one agent turn `Answers to your questions:` with every question and answer. Daemon restart mid-request reposts nothing. Verify zero topic edits on status changes, including legacy names with status emoji. Change the task title and verify one topic rename.
      App answer: declare two questions with a photo on Q1. Record message IDs using MTProto. Answer Q1 in Spur web. Q1 text and photo disappear, Q2 posts once, an ordinary reply stays. Answer Q2 in Spur web. Q2 disappears and one aggregate answer reaches the agent.
  14. Interface approval: daemon env `SPUR_REVIEW_APP_CONFIG` lists repository. Agent adds `--request-interface-approval <manifest>` to question call. Summary, surfaces and artifact name with Approve/Reject buttons; any allowed user's click approves once; same decision via `spur answer --option approved` with Telegram stopped. Spent button click: alert, no second delivery.
  15. Launch hold: needs claude that never acks its launch prompt. Write fake claude into `$SPUR_SESSION_WORK_DIR`, modeled on `v2/test/helpers/runtime.ts` fakeAgentScript: answers `--print`, drops first non-empty input per `$SPUR_SESSION` (marker file), ignores blank input, acks every later input with transcript user record + end_turn assistant record, across restarts. Before the launch prompt arrives, fake appends idle evidence to its transcript (`{"type":"assistant","message":{"role":"assistant","content":[],"stop_reason":"end_turn"}}`, as runtime.ts does): a transcript with only a `session` record classifies working (`v2/src/claude-jsonl-state.ts`), so the hold never reads waiting. Stop `isolated-ui` and `isolated-daemon`; run `SPUR_CLAUDE_BIN=<fake> scripts/spur-isolated-daemon.sh` in background; check `source.started`, no "owner-busy". Every CLI step uses `spur-isolated`, never bare `spur` (production). `spur-isolated list` answers before spawn. `spur-isolated spawn "$SPUR_PROJECT" <prompt> --agent claude`; CLI spawn has no Telegram origin, so send `/watch <id>` in the forum to create its topic. Reply-to in its topic within 10 min: placeholder "Received. <label> is thinking...", message queued. After 10 min: topic name stays fixed, no topic message; new reply-to gets "Received. <label> needs input in its terminal; your message is queued.", stays queued; `spur-isolated queue <id> list` shows hold age and needs_input. `spur-isolated pause <id>`, then `spur-isolated restore <id>`: queued messages deliver, fake log shows them acked; topic name stays fixed. Teardown: `spur-isolated daemon stop`, delete fake's `~/.claude/sessions` files, restart sidecars per SETUP 3.

  16. Disabled source: hand-written isolated config (sidecar writer drops extra sources): TEST bot source plus second telegram source and trigger with unset env refs. Expect one stderr line `Spur: projects.<p>.sources.<s> disabled: <fields> could not be resolved from the environment; triggers on this source are skipped`, no values; no registry error; TEST source started, no 401/409; forum message reaches agent (autoSpawn placeholder or answer). CLI calls pass `--config <isolated config>`; bare call from repo cwd auto-connects root spur.yaml.

  17. Unknown topic create: TEST bot only. Stop isolated daemon; seed `<isoDataDir>/source-state/telegram-topic-allocations/<id>.json` phase `unknown`, route = TEST source, `credentialHash` = sha256(TEST token) computed without printing; start daemon. Agent declares a question with 2 options: one General message, bold label, question, numbered options, settle hint, no keyboard; daemon restart reposts nothing. Reply-to it: "Message not delivered. Send it again." once, no new session in `spur-isolated list`, question still pending; `spur-isolated answer --session <id> --option <v>` answers. Settle from a human shell: `spur-isolated source settle --session <id>` returns `settled: true`; from an agent pane `403`; with a managed-topic receipt seeded for the session `400` naming the thread. Next question creates one topic, posts there with buttons; click answers. Pre-send: start daemon with `NODE_USE_ENV_PROXY=1 HTTPS_PROXY=http://127.0.0.1:<closed port>`; `spur-isolated source reply` on an unbound session: `400` "not sent (...ECONNREFUSED)" and no journal file when the proxy dial fails at connect (record the observed error shape otherwise); restart without proxy: reply creates one topic. After run: production `events.jsonl` has no test-project session.

      App answer: record the question's General message ID. Answer in Spur web before settling. Verify removal and no topic create. Repeat with `spur source settle` between posting and answering.
      Legacy General post: stop the isolated daemon and remove `generalRoute` from the recorded test question message. Restart, settle, then answer in Spur web. Verify removal by message ID.

  Voice needs isolated-ui/provider and existing process `SPUR_CONFIG` dir; stale path selects default provider, returns502 `missing_model`. Restart sidecar; check `/api/runtime/voice/transcribe` with `curl -F audio=@<file>`.


CLEANUP

  Stop the isolated daemon by pid, then `tmux -L spur-<port> kill-server`. Stop sidecars with `"$SPUR_SESSION_TOOL_DIR/spur-sidecar" stop --name <name>`. Keep the test bot and forum.
