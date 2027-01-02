/** Informational HTTP contracts. The daemon owns validation and authorization. */
export interface ContractField {
  name: string;
  type: string;
  required: boolean;
  description: string;
  default?: string | number | boolean;
}

export interface ContractBody {
  type: string;
  fields: readonly ContractField[];
  modes?: readonly string[];
  definitions?: string;
}

export interface ContractResponse {
  status: number;
  contentType: string;
  description: string;
}

export interface DaemonOperationExample {
  pathParams?: Record<string, string>;
  query?: Record<string, string>;
  body?: unknown;
}

export interface DaemonOperation {
  operationId: string;
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  path: string;
  summary: string;
  pathParams: readonly string[];
  pathParameters: readonly ContractField[];
  catchAllPathParams?: readonly string[];
  maxBodyBytes: number;
  query: readonly ContractField[];
  body: ContractBody | null;
  responses: readonly ContractResponse[];
  examples: readonly DaemonOperationExample[];
  sources: readonly string[];
  /** Daemon-to-daemon route; never listed or dispatched as an agent MCP operation. */
  agentHidden?: true;
}

const field = (
  name: string,
  type: string,
  description: string,
  required = false,
  defaultValue?: string | number | boolean,
): ContractField => ({
  name,
  type,
  required,
  description,
  ...(defaultValue !== undefined ? { default: defaultValue } : {}),
});

const body = (
  type: string,
  fields: readonly ContractField[],
  modes?: readonly string[],
): ContractBody => ({
  type,
  fields,
  ...(modes ? { modes } : {}),
});

const agent = field(
  "agent",
  '"claude"|"codex"|"cursor"|"opencode"',
  "Provider; project/default configuration applies when omitted.",
);
const model = field("model", "string", "Provider model identifier or configured alias.");
const effort = field(
  "reasoningEffort",
  '"none"|"minimal"|"low"|"medium"|"high"|"xhigh"|"max"|"ultra"',
  "Provider-supported reasoning effort. Claude uses its default if deferred effort is unverified or unsupported at launch.",
);
const nullableEffort: ContractField = { ...effort, type: `${effort.type}|null` };
const storeData = field("data", "object", "Document JSON object, at most 262144 bytes.", true);
const storeExpectedRev = field(
  "expectedRev",
  "integer",
  "Write only at this revision; 0 = absent.",
);
const storeLimit = field("limit", "integer 1..500", "Page size.", false, 100);
const taskExpectedRevision = field(
  "expectedRevision",
  "integer",
  "Write only at this revision; 409 revision_conflict otherwise.",
  true,
);
const taskPriority = field(
  "priority",
  '"low"|"normal"|"high"|"urgent"',
  "Task priority; create default normal.",
);
const taskLinks = field(
  "links",
  '({kind:"ticket"|"pr"|"url",url:string}|{kind:"branch",name:string})[]',
  "At most 20; replaces the list.",
);
const taskAssigned = field(
  "assignedAgent",
  "string|null",
  "Agent id ^[a-zA-Z0-9_-]{1,64}$; null clears.",
);
const taskDependsOn = field(
  "dependsOn",
  "string[]",
  "Task ids in the same project, at most 50; replaces the list; no self or cycle.",
);
const taskPaused = field("paused", "boolean", "Stored pause flag.");
const taskDescription = field("description", "string", "At most 20000 chars.");
const taskViewResponse =
  'TaskView {project,id,revision,title,description,status,final:boolean,priority,source:{kind:"manual"}|{kind:"linear",externalId:string,url:string},links,assignedAgent:string|null,assignee:null|{kind:"agent"|"member",id:string},dependsOn:string[],paused,createdAt,updatedAt,archivedAt:string|null,retentionDays:integer|null}. 503 task_store_busy when the task store is locked; retry.';
const taskOperatorAuth = "Verified project operator bearer required.";
const taskWriteAuth = "Protected projects require verified task write authority.";
const taskQueuePolicyResponse =
  "{policy,activation?} with policy revision, rules and activation epoch.";
const taskStatusSetResponse =
  "StatusSetView {project,custom:boolean,revision (0 when default),statuses:{id,name,color?,order}[] by order,initialStatus,finalStatuses}. 503 task_store_busy when the task store is locked; retry.";
const agentDefinitionResponse =
  'AgentDefinitionView {project,id,revision,name,runtime:"claude"|"codex"|"cursor"|"opencode",model?,mode?,prompt,readOnly:boolean,maxCopies,onDone:{from,to}[],createdAt,updatedAt}. 503 task_store_busy when the task store is locked; retry.';
const pageSummaryResponse =
  'PageSummary {id,title,icon?,agent,path,url,source?:{path:string},sync?:{state:"pending"|"syncing"|"synced"|"error",root?:string,lastSyncedAt?:string,error?:string}}. Sync appears only for sourced Pages; lastSyncedAt is the last successful reconciliation ISO time and is retained on errors; error appears only in error state.';
const taskStatusResponse =
  'TaskStatusView {revision:number,state?:"completed"|"needs_input",request?:{id:string,askedAt:string,questions:{question:string,options?:{text:string,value:string,description?:string}[],images?:string[],multiSelect?:true}[],answers:({kind:"option",value:string}|{kind:"options",values:string[]}|{kind:"text",text:string})[]}}. answers.length is the current question index. Revision is a nonnegative safe integer (0 on legacy records); state and request are present only for a current running launch and revision. Clearing omits state; runtime and artifacts remain.';
const storeTooLarge: ContractResponse = {
  status: 413,
  contentType: "application/json",
  description: "Document over 262144 bytes or store file over 64 MiB.",
};
const attachments = field(
  "attachments",
  "{name:string,data:string}[]",
  "Files: name and base64-encoded content.",
);
const overrides = field(
  "overrides",
  "{worktree?:boolean,defaultBranch?:string}",
  "Override project workspace settings.",
);
const forceQuota = field(
  "forceQuota",
  "boolean",
  "Human override of a usage limit: clears the account cooldown or session limit that refuses the request. MCP origin or caller-session header: 403.",
  false,
  false,
);
const subscriptionFields = [
  field("targetSessionId", "string", "Session whose state transitions trigger delivery.", true),
  field(
    "states",
    '("working"|"waiting"|"completed"|"needs_input"|"rate_limited"|"stale"|"stopped"|"error"|"killed")[]',
    "Nonempty target states.",
    true,
  ),
  field("message", "string", "Delivery message override."),
] as const;
const spawn = body("SpawnSessionRequest", [
  field("project", "string", "Configured, unconfigured or shepherd project ID.", true),
  field("prompt", "string", "Initial task prompt."),
  attachments,
  field("steps", "string[]", "Startup shell steps."),
  agent,
  model,
  effort,
  field("mode", "string", "Configured project session mode."),
  field("planMode", "boolean", "Provider plan mode."),
  field(
    "restrictWrites",
    "boolean",
    "Agent write restriction setting; does not restrict MCP rights.",
  ),
  field(
    "allowedTriggers",
    "string[]",
    "Allowed send trigger IDs. Omit to allow all; [] blocks every send trigger, including CI failure alerts. Carried by respawn and handoff.",
  ),
  field("branch", "string", "Workspace branch; project naming constraints apply."),
  field(
    "prAlertOwner",
    "boolean",
    "Opt into exclusive native PR CI and conflict alerts; requires an allowed send route for each class.",
  ),
  overrides,
  field(
    "reuseWorkspaceSessionId",
    "string",
    "Reuse the named session workspace. Takes closeout from a completed, killed, errored, budget-limited, token-budget-stopped or manually paused owner.",
  ),
  field(
    "taskId",
    "string",
    "Existing task id in the same project; default: new task, or the workspace task with reuseWorkspaceSessionId. Incompatible with reuseWorkspaceSessionId. Unknown 404 task_not_found. Runs in the task's one worktree; a second writing session 409 task_writer_busy, restrictWrites joins; 409 task_worktree_conflict retry.",
  ),
  field("originalTaskPrompt", "string", "Original task retained across task handoffs."),
  field("bareSpawnMessage", "boolean", "Use the supplied task without normal spawn wrapping."),
  field("configPath", "string", "Project configuration path."),
  field("preflightBatchId", "string", "Reuse a project preflight batch."),
  field("slots", "{links?:{label:string,url:string}[]}", "Initial session links."),
  field("selfDestruct", "{enabled:boolean,conditions?:string}", "Automatic cleanup conditions."),
  field("bootstrap", "boolean", "Bootstrap session workspace."),
  field("claudeAccountId", "string", "Claude account ID used for launch."),
  field("authAccountId", "string|null", "Saved provider account; omitted/null uses Auto."),
  field(
    "useHostAuth",
    "true",
    "Human-only selection of a distinct native login. Excludes saved accounts and leased Codex.",
  ),
  field(
    "subscriptions",
    '{targetSessionId:string,states:("working"|"waiting"|"completed"|"needs_input"|"rate_limited"|"stale"|"stopped"|"error"|"killed")[],message?:string}[]',
    "At most 20 state subscriptions; referenced sessions must exist.",
  ),
  field(
    "idempotencyKey",
    "string",
    "1-128 chars, no control characters. Same key and request returns the existing session with replayed:true (201); different request or project returns 409 idempotency_key_conflict {code,sessionId,error}. Global; kept until spur gc archives the session; a key whose spawn errored keeps returning that session.",
  ),
  forceQuota,
]);
const send = body("SendMessageRequest", [
  field("message", "string", "Message text; attachments may accompany the message.", true),
  attachments,
  field("queue", "boolean", "Queue delivery while session is busy."),
  field(
    "interrupt",
    "boolean",
    "Requires queue:false; interrupts active work, killing the tool call in flight. Repeats within 5 seconds queue at the tail; waiting sessions receive ordinary delivery.",
  ),
  forceQuota,
  field(
    "wakeIfStopped",
    "boolean",
    "Operator plain text only. Accept into the queue before native resume. Hold unconfirmed input for acknowledgement.",
    false,
    false,
  ),
]);
const restore = body("RestoreSessionRequest", [
  field("operationId", "string", "Optional lifecycle operation ID for receipt reconciliation."),
  field(
    "restart",
    "boolean",
    "Restart a running terminal session with no queued cold prompts; restore endpoint only.",
    false,
    false,
  ),
  field(
    "force",
    "boolean",
    "Bypass duplicate-launch guard; never bypass surviving pane process guard.",
    false,
    false,
  ),
  field("overrideTokenBudget", "boolean", "Override token budget restriction.", false, false),
  forceQuota,
]);
const limit = field("limit", "integer", "Maximum returned entries.", false, 200);
const project = field("configPath", "string", "Nonblank project configuration path.", true);
const cronJobIdentity = [
  field("project", "string", "Existing project ID.", true),
  field("source", "string", "Existing Cron source ID.", true),
  field("trigger", "string", "Bound spawn trigger ID. Omit for source settings.", false),
];
const cronJobValidation: readonly ContractResponse[] = [
  {
    status: 422,
    contentType: "application/json",
    description:
      "Invalid config/schedule/block or unsupported YAML/action; error, code and optional field.",
  },
];
const cronJobUpdate: ContractBody = {
  ...body("CronJobEditUpdate", [
    field("revision", "string", "64 lowercase SHA256 hex characters from the disk draft.", true),
    field("schedule", "string", "Cron schedule shared by all triggers on this source.", true),
    field("enabled", "boolean", "Enable the cron source. Omission preserves its disk value."),
    field(
      "blocks",
      "CronJobEditBlock[]",
      "Empty for source settings. For spawn triggers, keep block order/count; null clears an override.",
      true,
    ),
  ]),
  definitions: `interface CronJobEditBlock { prompt: string; agent: ${agent.type}|null; model: string|null; reasoningEffort: ${effort.type}|null; }`,
};
const requestBodies = {
  spawn,
  send,
  restore,
  createProject: body("CreateProjectRequest", [
    field("displayName", "string", "Nonblank display name.", true),
    field("prefix", "string", "Nonblank project prefix.", true),
    field("path", "string", "Nonblank workspace root."),
    field("createMissing", "boolean", "Create missing project directory."),
  ]),
  updateProject: body("UpdateProjectRequest", [
    field("displayName", "string", "Nonblank display name.", true),
    field("prefix", "string", "Nonblank project prefix.", true),
    field("path", "string", "Nonblank workspace root.", true),
  ]),
  preflight: body("PreflightRequest", [
    field("project", "string", "Ignored: project comes from path."),
    field("prompt", "string", "Task prompt.", true),
    agent,
    field(
      "authAccountId",
      "string|null",
      "Claude preview: omit for host, null for Auto, ID to pin.",
    ),
    overrides,
    field("preflightBatchId", "string", "Existing preflight batch ID."),
  ]),
  subscription: body("SubscribeSessionStatesRequest", subscriptionFields),
  wake: body(
    "ScheduleSessionWakeRequest | UpdateSessionWakeMessageRequest | DispatchSessionWakeRequest",
    [
      field("at", "string", "Future ISO timestamp; excludes delayMs; schedule mode only."),
      field(
        "delayMs",
        "positive finite number",
        "Relative delay in milliseconds; excludes at; schedule mode only.",
      ),
      field(
        "intervalMs",
        "positive finite number",
        "Repeating interval; stopCondition required; first wake uses at, delayMs or intervalMs.",
      ),
      field(
        "dailyAt",
        "string[]",
        "Nonempty unique local HH:MM times from 00:00 through 23:59; excludes at/delayMs/intervalMs; requires stopCondition.",
      ),
      field(
        "stopCondition",
        "string",
        "Nonblank required for interval/daily wakes; schedule mode only.",
      ),
      field(
        "message",
        "string",
        "Schedule message; nonblank required for target message update; forbidden with dispatch.",
      ),
      field(
        "target",
        '"scheduled"|"interval"|"daily"',
        "Select existing wake; excludes all schedule fields.",
      ),
      field(
        "dispatch",
        "true",
        "Dispatch selected target immediately; requires target and forbids message.",
      ),
    ],
    [
      "schedule once: omit target/intervalMs/dailyAt; exactly one of at or delayMs",
      "schedule interval: positive intervalMs and nonblank stopCondition; optional at or delayMs",
      "schedule daily: nonempty unique dailyAt and nonblank stopCondition; no at/delayMs/intervalMs",
      "update: target and nonblank message; no scheduling fields",
      "dispatch: target and dispatch:true; no message or scheduling fields",
    ],
  ),
  todo: body(
    "TodoMutationRequest",
    [
      field(
        "action",
        '"add"|"complete"|"cancel"|"hold"|"resume"',
        "Discriminator; unknown fields rejected.",
        true,
      ),
      field("text", "string", "Nonblank; required only for add."),
      field("reason", "string", "Nonblank; required for add, complete, cancel, hold."),
      field("itemId", "string", "Nonblank; required except add."),
      field("blocker", '"external"|"human"', "Required only for hold."),
      field(
        "requiredHumanAction",
        "string",
        "Nonblank required for hold with human blocker; forbidden with external blocker.",
      ),
      field(
        "waitFor",
        'Array<{kind:"pr",url:string}|{kind:"session",sessionId:string}>',
        "Hold with external blocker only. One or two targets of distinct kinds; pr url is a GitHub pull request URL. Refused with 400 invalid_todo_request for the holder itself, an unknown or ended session, or a merged, closed or missing PR.",
      ),
    ],
    [
      "add:{action,text,reason}",
      "complete/cancel:{action,itemId,reason}",
      "hold:{action,itemId,reason,blocker,requiredHumanAction?,waitFor?}",
      "resume:{action,itemId}",
    ],
  ),
  taskStatus: body("TaskStatusRequest", [
    field(
      "state",
      '"completed"|"needs_input"|"clear"',
      "Declared outcome; clear removes it. Completed requires nonempty resolved ToDo; 409 todo_ledger_empty or todo_open_work otherwise.",
      true,
    ),
    field(
      "revision",
      "integer 0..9007199254740991",
      "Retained task-start revision; stale values return 409 stale_task_status.",
      true,
    ),
    field(
      "agentLaunchId",
      "string",
      "Nonblank current launch identity; mismatched launch or non-running lifecycle returns 409 stale_task_status. Does not supply caller identity.",
      true,
    ),
    field(
      "questions",
      "{question:string,options?:{text:string,value:string,description?:string}[],images?:string[],multiSelect?:true}[]",
      "Required for needs_input; forbidden for other outcomes. 1..10 questions answered in order, delivered together after the last. question trimmed 1..500; options at most 8, unique text 1..64, value 1..200, description 1..120; multiSelect needs 2+ options; images at most 10 artifact-relative PNG/JPEG/WebP ids and 10000000 bytes across the request. An identical re-declare keeps the request id and answers.",
    ),
    field(
      "interfaceManifest",
      '{version:1,repository:string,baseBranch:string,surfaces:{kind:"UI"|"CLI"|"config"|"API"|"prompt"|"workflow",id:string,before:string[],after:string[],constraints:string[]}[]}',
      "Requires exactly one question without options: the request becomes interface consent; the question is its summary, cut to 300 characters. Repository/base/branch must match review policy. A pending request for the same manifest keeps its challenge.",
    ),
  ]),
  snapshot: body("WriteSnapshotRequest", [
    field(
      "content",
      "string",
      "Nonblank Markdown; at most projects.<id>.snapshots.maxBytes.",
      true,
    ),
    field(
      "final",
      "boolean",
      "Mark as the final snapshot; stored trigger becomes final.",
      false,
      false,
    ),
  ]),
  complete: body(
    "CompleteSessionRequest",
    [
      field("operationId", "string", "Lifecycle operation ID."),
      field("scope", '"session"|"desk"', "Completion scope.", false, "session"),
      field("prAction", '"leave_open"|"close"', "Required when an open PR needs disposition."),
      field("skipPrCheck", "boolean", "Skip PR lookup.", false, false),
      field("skipRuntimeTeardown", "boolean", "Internal DTO field; HTTP parser ignores it."),
    ],
    ["session: complete one session", "desk: complete desk and children"],
  ),
  kill: body("KillSessionRequest", [
    field("force", "boolean", "Force runtime termination.", false, false),
    field("prAction", '"leave_open"|"close"', "Open PR disposition."),
    field("skipPrCheck", "boolean", "Skip PR lookup.", false, false),
  ]),
  respawn: body("RespawnSessionRequest", [
    field("prompt", "string", "Replacement task prompt."),
    attachments,
    field("startupAttachmentIds", "string[]", "Reuse retained attachment IDs."),
    field("terminateSessionId", "string", "Complete this session after replacement spawn."),
    field("forceKillSource", "boolean", "Force source runtime cleanup."),
    agent,
    model,
    nullableEffort,
    field("authAccountId", "string|null", "Saved account or null for Auto; omission inherits."),
    field("useHostAuth", "true", "Use a distinct native login instead of inheriting. Human-only."),
    forceQuota,
  ]),
  handoff: body("HandoffSessionRequest", [
    { ...agent, required: true },
    model,
    nullableEffort,
    field("notes", "string", "Handoff context for new agent."),
    field(
      "idempotencyKey",
      "string",
      "1-128 chars, no control characters. Retry with the same key and request returns the existing successor with replayed:true (200); different request returns 409 idempotency_key_conflict with sessionId = successor. Scoped to the source session.",
    ),
  ]),
  slots: body("UpdateSessionSlotsRequest", [
    field("title", "string", "Session title."),
    field("clearTitle", "boolean", "Clear title."),
    field("setTitleIfAbsent", "boolean", "Set only when title absent."),
    field("source", '"manual"|"agent"', "Title author."),
    field("links", "{label:string,url:string}[]", "Links to set."),
    field("unlinkLabels", "string[]", "Link labels to remove."),
    field("tags", "string[]", "Tags to add."),
    field("untags", "string[]", "Tags to remove."),
  ]),
};

interface OperationOptions {
  query?: readonly ContractField[];
  body?: ContractBody;
  examples?: readonly DaemonOperationExample[];
  response?: string;
  status?: number;
  catchAllPathParams?: readonly string[];
  source?: string;
  extraResponses?: readonly ContractResponse[];
  agentHidden?: true;
}

function operation(
  operationId: string,
  method: DaemonOperation["method"],
  path: string,
  summary: string,
  options: OperationOptions = {},
): DaemonOperation {
  const pathParams = [...path.matchAll(/\{([^}]+)\}/g)].map((match) => match[0].slice(1, -1));
  const examplePathParams = Object.fromEntries(
    pathParams.map((name) => [
      name,
      name === "scope" ? "task" : name === "path" ? "output.txt" : `example-${name}`,
    ]),
  );
  return {
    operationId,
    method,
    path,
    summary,
    pathParams,
    pathParameters: pathParams.map((name) =>
      field(
        name,
        name === "scope" ? '"task"|"project"|"global"' : "string",
        name === "key"
          ? "Memory key: ^[a-z0-9][a-z0-9._-]{0,63}$."
          : name === "path"
            ? "Artifact ID/path; slash-separated segments are independently encoded."
            : `Required ${name}; supplied as an unescaped value and encoded by the gateway.`,
        true,
      ),
    ),
    maxBodyBytes: [
      "spawn_session",
      "spawn_background_session",
      "spawn_shepherd",
      "send_message",
      "respawn_session",
      "reply_to_source",
    ].includes(operationId)
      ? 15_000_000
      : 1_000_000,
    ...(options.catchAllPathParams ? { catchAllPathParams: options.catchAllPathParams } : {}),
    query: options.query ?? [],
    body: options.body ?? null,
    responses: [
      {
        status: options.status ?? 200,
        contentType:
          operationId === "get_artifact"
            ? "application/octet-stream (stored MIME)"
            : operationId === "get_closeout_file"
              ? "application/octet-stream"
              : "application/json",
        description:
          options.response ?? "Daemon operation result; response is forwarded without projection.",
      },
      {
        status: 400,
        contentType: "application/json",
        description: "Invalid request; error contains daemon message/code.",
      },
      {
        status: 404,
        contentType: "application/json",
        description: "Referenced resource does not exist.",
      },
      {
        status: 409,
        contentType: "application/json",
        description:
          "State/lifecycle conflict; includes operation receipt or available actions when provided.",
      },
      {
        status: 403,
        contentType: "application/json",
        description: "Actor or issued-handle authorization rejected; error body retained.",
      },
      {
        status: 429,
        contentType: "application/json",
        description: "Provider/session rate limit; daemon message and retry-after header retained.",
      },
      {
        status: 502,
        contentType: "application/json",
        description: "Upstream runtime or retained-pane probe failed.",
      },
      {
        status: 500,
        contentType: "application/json",
        description: "Daemon operation failed; error body retained.",
      },
      {
        status: 503,
        contentType: "application/json",
        description: "Daemon starting or upstream dependency unavailable.",
      },
      ...(options.extraResponses ?? []),
    ],
    examples: (options.examples ?? [{}]).map((example) => ({
      ...(pathParams.length ? { pathParams: examplePathParams } : {}),
      ...example,
    })),
    sources: ["v2/src/server.ts", options.source ?? "v2/src/types.ts"],
    ...(options.agentHidden ? { agentHidden: true as const } : {}),
  };
}

/** Every concrete daemon route, including discriminator alternatives. */
export const DAEMON_OPERATIONS: readonly DaemonOperation[] = [
  operation(
    "get_info",
    "GET",
    "/info",
    "Daemon identity, API/build version and runtime configuration.",
    { response: "RuntimeInfo" },
  ),
  operation("get_headroom", "GET", "/headroom", "Host/session admission capacity."),
  operation(
    "list_auth_accounts",
    "GET",
    "/auth-accounts",
    "Saved provider accounts and pools. With includeHost=true and a known project, hostIdentities contains selectable native logins by provider.",
    {
      query: [
        field("agent", '"claude"|"codex"', "Optional provider filter."),
        field(
          "includeHost",
          '"true"',
          "Include selectable native login identities for the project.",
        ),
        field(
          "project",
          "string",
          "Target project ID. Omitted or unknown returns managed profiles only.",
        ),
      ],
    },
  ),
  operation(
    "add_auth_account",
    "POST",
    "/auth-accounts",
    "Create a saved provider authorization account.",
    {
      body: body("AddAuthAccountRequest", [
        field("provider", '"claude"|"codex"', "Provider.", true),
      ]),
      examples: [{ body: { provider: "codex" } }],
    },
  ),
  operation(
    "remove_auth_account",
    "DELETE",
    "/auth-accounts/{accountId}",
    "Remove an unused authorization account.",
  ),
  operation(
    "login_auth_account",
    "POST",
    "/auth-accounts/{accountId}/login",
    "Start provider sign-in; Claude oauth, Codex device (default) or browser.",
    {
      body: body("StartAuthAccountLoginRequest", [
        field(
          "method",
          '"oauth"|"device"|"browser"',
          "Sign-in method; default oauth for Claude, device for Codex; other provider combinations: 400.",
        ),
      ]),
      examples: [{ body: { method: "browser" } }],
    },
  ),
  operation(
    "set_auth_account_api_key",
    "POST",
    "/auth-accounts/{accountId}/api-key",
    "Sign in with a provider API key; saved only after a test request succeeds.",
    {
      body: body("SetAuthAccountApiKeyRequest", [
        field("apiKey", "string", "Provider API key; never returned or logged.", true),
      ]),
      examples: [{ body: { apiKey: "<api-key>" } }],
    },
  ),
  operation(
    "clear_auth_account_limit",
    "POST",
    "/auth-accounts/{accountId}/clear-limit",
    "Human override: clear the account's quota cooldown; returns {accountId,cleared}. MCP origin or caller-session header: 403.",
    {
      body: body("ClearAuthAccountLimitRequest", []),
      examples: [{ body: {} }],
    },
  ),
  operation(
    "list_auth_alerts",
    "GET",
    "/auth-alerts",
    "Broken managed-account and host sign-ins; one row per breakage.",
  ),
  operation(
    "start_auth_terminal_login",
    "POST",
    "/auth-terminal-logins",
    "Start a native CLI sign-in in a tmux terminal for an account or the host; a repeat for the same target restarts. The response carries command, the display string of the native login command.",
    {
      body: body("StartAuthTerminalLoginRequest", [
        field("accountId", "string", "Managed account; excludes host."),
        field("host", '"claude"|"codex"', "Host login; excludes accountId."),
      ]),
      examples: [{ body: { accountId: "example-accountId" } }, { body: { host: "codex" } }],
    },
  ),
  operation(
    "get_auth_terminal_login",
    "GET",
    "/auth-terminal-logins/{id}",
    "Read terminal sign-in status, reason and login command; 404 unknown id.",
  ),
  operation(
    "stop_auth_terminal_login",
    "DELETE",
    "/auth-terminal-logins/{id}",
    "Stop a terminal sign-in and delete its throwaway home.",
  ),
  operation(
    "get_auth_account_login",
    "GET",
    "/auth-accounts/{accountId}/login-status",
    "Read OAuth readiness and sign-in instructions.",
  ),
  operation(
    "submit_auth_account_login",
    "POST",
    "/auth-accounts/{accountId}/login-input",
    "Submit a sign-in code or cancel login.",
    {
      body: body("AuthAccountLoginInput", [
        field("input", "string", "Authorization code; excludes cancel."),
        field("cancel", "boolean", "Cancel active login; excludes input."),
      ]),
      examples: [{ body: { input: "authorization-code" } }, { body: { cancel: true } }],
    },
  ),
  operation(
    "update_auth_pool",
    "PATCH",
    "/auth-pools/{provider}",
    "Update provider-wide default and quota rotation; creates a missing pool.",
    {
      body: body("UpdateAuthPoolRequest", [
        field("defaultAccountId", "string|null", "Ready default account."),
        field("autoRotate", "boolean", "Rotate Auto sessions on quota."),
      ]),
    },
  ),
  operation(
    "issue_auth_lease",
    "POST",
    "/auth-leases",
    "Bind an isolated daemon's Codex session to this pool; response carries the routing token.",
    {
      body: body("IssueAuthLeaseRequest", [
        field("provider", '"codex"', "Provider.", true),
        field("leaseId", "string", "^lease_[0-9a-f]{32}$; never a session ID.", true),
        field("ownerDir", "string", "Absolute directory holding the running owner.sock.", true),
      ]),
      status: 201,
      response:
        "AuthRegistration {sessionId,provider,mode,accountId,effectiveAccountId,generation,endpoint,token}",
      examples: [],
      agentHidden: true,
    },
  ),
  operation(
    "release_auth_lease",
    "DELETE",
    "/auth-leases/{leaseId}",
    "Revoke an authorization lease binding; unknown lease IDs succeed.",
    { examples: [], agentHidden: true },
  ),
  operation(
    "get_usage",
    "GET",
    "/usage",
    "Provider quota windows and session token totals; tokens excluded.",
  ),
  operation(
    "list_deploy_versions",
    "GET",
    "/deploy/versions",
    "Installed version, published releases and update policy.",
  ),
  operation(
    "get_deploy_status",
    "GET",
    "/deploy/switch/status",
    "Version-switch progress and outcome.",
  ),
  operation(
    "switch_deploy_version",
    "POST",
    "/deploy/switch",
    "Switch installed npm version; source checkouts refuse.",
    {
      body: body("DeploySwitchRequest", [
        field("version", "string", "Published nondeprecated release semver.", true),
      ]),
      examples: [{ body: { version: "1.0.0" } }],
      status: 202,
    },
  ),
  operation("set_auto_update", "POST", "/deploy/auto-update", "Set automatic update policy.", {
    body: body("AutoUpdateRequest", [
      field("enabled", "boolean", "Enable automatic updates.", true),
    ]),
    examples: [{ body: { enabled: false } }],
  }),
  operation(
    "list_claude_accounts",
    "GET",
    "/claude-accounts",
    "Claude account summaries; credentials excluded.",
  ),
  operation(
    "add_claude_account",
    "POST",
    "/claude-accounts/add",
    "Create account and start interactive login.",
    {
      body: body("AddAccountRequest", [field("label", "string", "Optional account label.")]),
      examples: [{ body: { label: "Work" } }],
      status: 201,
    },
  ),
  operation(
    "remove_claude_account",
    "POST",
    "/claude-accounts/remove",
    "Remove account; in-use accounts conflict.",
    {
      body: body("RemoveAccountRequest", [field("id", "string", "Nonblank account ID.", true)]),
      examples: [{ body: { id: "example-account" } }],
    },
  ),
  operation(
    "finish_claude_login",
    "POST",
    "/claude-accounts/{accountId}/finish-login",
    "Finish interactive account login.",
  ),
  operation(
    "get_claude_login_status",
    "GET",
    "/claude-accounts/{accountId}/login-status",
    "Read interactive login progress.",
  ),
  operation(
    "list_sessions",
    "GET",
    "/sessions",
    "List sessions including shepherd and unconfigured projects.",
    {
      query: [
        field(
          "includeCompleted",
          "boolean-string",
          "1 or true includes completed sessions.",
          false,
          false,
        ),
        field("view", '"full"|"dashboard"|"summary"', "Session detail projection.", false, "full"),
        field("link", "string[]", "Repeatable link label or label=URL; all must match."),
        field("project", "string[]", "Summary only: repeatable project IDs; any matches."),
        field("state", "string[]", "Summary only: repeatable classified states; any matches."),
        field(
          "scope",
          '"active"|"history"|"all"',
          "Summary only: active excludes completed and killed status.",
        ),
        field("limit", "integer", "Summary only: maximum row count, 1..100 (default 20)."),
        field(
          "checkHistory",
          '"1"',
          "Optional history revision on the first active or all summary page.",
        ),
        field(
          "cursor",
          "string",
          "Summary only: nextCursor from the preceding page with the same filters.",
        ),
        field(
          "search",
          "string",
          "Summary only: annotate task, title, or branch matches, up to 512 characters.",
        ),
      ],
      examples: [{ query: { includeCompleted: "true", view: "full" } }],
      response:
        "SessionListView[] or { sessions, nextCursor } for summary; x-spur-lifecycle-instance-id header. Full and dashboard rows carry optional submitInputUnknown:true. Full, dashboard and summary rows include recoveryRestriction for unresolved or abandoned prelaunch handoff successors.",
    },
  ),
  operation(
    "list_session_transitions",
    "GET",
    "/sessions/transitions",
    "Poll retained session lifecycle transitions with event-time links.",
    {
      query: [
        field("since", "string", "Exclusive opaque cursor; omitted starts oldest retained."),
        field("link", "string[]", "Repeatable S5 link label or label=URL; all must match."),
        field("limit", "integer", "Matching entries per page, 1..1000.", false, 200),
        field("kinds", "string", "Comma-separated status,state; omitted excludes live chatter."),
      ],
      examples: [{ query: { link: "tracker=https://example.com/tasks/42", limit: "200" } }],
      response: "SessionTransitionsResponse {entries,nextCursor,hasMore}; invalid cursor 400.",
      extraResponses: [
        {
          status: 410,
          contentType: "application/json",
          description:
            "Expired cursor: {error,floorCursor,latestCursor}; full-list resync required.",
        },
      ],
      source: "v2/src/session-transitions.ts",
    },
  ),
  operation(
    "list_projects",
    "GET",
    "/projects",
    "List every configured, unconfigured and shepherd project.",
    { response: "ProjectListEntry[]" },
  ),
  operation(
    "list_cron_jobs",
    "GET",
    "/projects/cron",
    "List cron sources with enabled state, bound triggers, owner-file drift and last observed events.",
    {
      query: [field("project", "string", "Project id; omit for all projects.", false)],
      examples: [{}, { query: { project: "example-project" } }],
      response: "CronJobsResponse",
    },
  ),
  operation(
    "get_cron_job_draft",
    "GET",
    "/projects/cron/edit",
    "Read the cron source settings and optional spawn settings from YAML.",
    {
      query: cronJobIdentity,
      examples: [
        { query: { project: "example-project", source: "nightly", trigger: "audit" } },
        { query: { project: "example-project", source: "nightly" } },
      ],
      response:
        "CronJobEditDraft; disk values including enabled, owner, revision and shared-source trigger IDs.",
      source: "v2/src/cron-job-editor.ts",
      extraResponses: cronJobValidation,
    },
  ),
  operation(
    "save_cron_job_draft",
    "PATCH",
    "/projects/cron/edit",
    "Save cron source settings and optional spawn settings to YAML and reload automation.",
    {
      query: cronJobIdentity,
      body: cronJobUpdate,
      examples: [
        {
          query: { project: "example-project", source: "nightly", trigger: "audit" },
          body: {
            revision: "a".repeat(64),
            schedule: "0 4 * * *",
            blocks: [
              {
                prompt: "Inspect scheduled tasks",
                agent: null,
                model: null,
                reasoningEffort: null,
              },
            ],
          },
        },
        {
          query: { project: "example-project", source: "nightly" },
          body: {
            revision: "a".repeat(64),
            schedule: "0 4 * * *",
            enabled: false,
            blocks: [],
          },
        },
      ],
      response: 'CronJobEditResult; saved:true, activation:"applied"|"failed"; reloads automation.',
      source: "v2/src/cron-job-editor.ts",
      extraResponses: cronJobValidation,
    },
  ),
  operation("list_backlog", "GET", "/backlog/available", "List available backlog work.", {
    query: [
      field(
        "project",
        "string",
        "Scope to available work without an active owner in this project.",
      ),
    ],
  }),
  operation(
    "bind_jira_issue",
    "POST",
    "/backlog/jira/bindings",
    "Bind an issue in a configured Jira Backlog to an existing or new task.",
    {
      body: body("BindJiraIssueRequest", [
        field("project", "string", "Project containing the Jira backlog.", true),
        field("backlogId", "string", "Backlog ID from list_backlog.", true),
        field("externalId", "string", "Native Jira issue ID from list_backlog.", true),
        field("action", '"link"|"take"', "link binds an existing task; take creates one.", true),
        field("taskId", "string", "Task to bind; required for link, rejected for take."),
      ]),
      status: 201,
      examples: [],
      response:
        '{binding:{provider:"jira",issueId,project,taskId,action},task:TaskView,replayed:boolean}. 200 replay, 201 first bind, 403 task_forbidden, 404 jira_backlog_not_configured|issue_not_in_backlog|task_not_found, 409 binding_conflict, 503 jira_unavailable|task_store_busy.',
      source: "v2/src/backlog/jira-backlog.ts",
      agentHidden: true,
    },
  ),
  operation(
    "list_linear_backlog",
    "GET",
    "/backlog/linear",
    "Read the project's verified Linear Backlog issues live.",
    {
      query: [field("project", "string", "Project with linearBacklog configured.", true)],
      examples: [],
      response:
        "{items:{externalId,key,title,url}[],truncated:boolean}. 404 linear_not_configured; 503 linear_unavailable {reason}.",
      source: "v2/src/backlog/linear-backlog.ts",
      agentHidden: true,
    },
  ),
  operation(
    "bind_linear_issue",
    "POST",
    "/backlog/linear/bindings",
    "Bind a Linear Backlog issue to an existing task (link) or a new task (take); no session starts.",
    {
      body: body("BindLinearIssueRequest", [
        field("project", "string", "Project with linearBacklog configured.", true),
        field("externalId", "string", "externalId from list_linear_backlog.", true),
        field("action", '"link"|"take"', "link binds an existing task; take creates one.", true),
        field("taskId", "string", "Task to bind; required for link, rejected for take."),
      ]),
      status: 201,
      examples: [],
      response:
        '{binding:{provider:"linear",organizationId,issueId,project,taskId,action},task:TaskView,replayed:boolean}. 201 first bind, 200 same replay. 409 binding_conflict; 404 linear_not_configured|issue_not_in_backlog|task_not_found; 503 linear_unavailable {reason}.',
      source: "v2/src/backlog/linear-backlog.ts",
      agentHidden: true,
    },
  ),
  operation("list_models", "GET", "/models", "Discover provider model catalog.", {
    query: [{ ...agent, required: true }],
    examples: [{ query: { agent: "codex" } }],
  }),
  operation("create_project", "POST", "/projects", "Create an unconfigured project.", {
    body: requestBodies.createProject,
    examples: [
      { body: { displayName: "Example", prefix: "ex", path: "~/example", createMissing: true } },
    ],
    status: 201,
    response: "CreateProjectResponse",
  }),
  operation(
    "update_project",
    "PATCH",
    "/projects/{projectId}",
    "Update unconfigured project name, prefix and path.",
    {
      body: requestBodies.updateProject,
      examples: [{ body: { displayName: "Example", prefix: "ex", path: "~/example" } }],
    },
  ),
  operation(
    "delete_project",
    "DELETE",
    "/projects/{projectId}",
    "Delete unconfigured project or disconnect configured project.",
  ),
  operation(
    "connect_project",
    "POST",
    "/projects/connect",
    "Connect project config and reload automation.",
    {
      body: body("ConnectProjectConfigRequest", [project]),
      examples: [{ body: { configPath: "~/example/spur.yaml" } }],
    },
  ),
  operation(
    "disconnect_project",
    "POST",
    "/projects/disconnect",
    "Disconnect project config and reload automation.",
    {
      body: body("DisconnectProjectConfigRequest", [project]),
      examples: [{ body: { configPath: "~/example/spur.yaml" } }],
    },
  ),
  operation(
    "create_preflight_batch",
    "POST",
    "/projects/{projectId}/preflight-batches",
    "Create project preflight batch.",
  ),
  operation(
    "preflight_project",
    "POST",
    "/projects/{projectId}/preflight",
    "Run task preflight for path project.",
    {
      body: requestBodies.preflight,
      examples: [{ body: { prompt: "Inspect the task", agent: "codex" } }],
      response: "PreflightResponse",
    },
  ),
  operation(
    "list_project_commands",
    "GET",
    "/projects/{projectId}/slash-commands",
    "Discover project slash commands.",
    { query: [agent], examples: [{ query: { agent: "codex" } }] },
  ),
  operation(
    "get_spawn_defaults",
    "GET",
    "/projects/{projectId}/spawn-defaults",
    "Resolve model, effort and workspace defaults.",
    {
      query: [{ ...agent, required: true }],
      examples: [{ query: { agent: "codex" } }],
      response: "SpawnDefaultsResponse",
    },
  ),
  operation(
    "get_branch_status",
    "GET",
    "/projects/{projectId}/branches/exists",
    "Check local/remote branch and checkout.",
    {
      query: [field("name", "string", "Branch name.", true)],
      examples: [{ query: { name: "feature/example" } }],
      response: "BranchExistsResponse",
    },
  ),
  operation(
    "get_session",
    "GET",
    "/sessions/{sessionId}",
    "Read complete session state, lifecycle, services and artifacts. Active interface consent can coexist with nativePrompt.",
    {
      response:
        "SessionView with optional submitInputUnknown:true for uncertain current input and recoveryRestriction for an unresolved or abandoned prelaunch handoff successor",
    },
  ),
  operation(
    "list_session_memory",
    "GET",
    "/sessions/{sessionId}/session-memory",
    "List task session-memory records.",
  ),
  operation(
    "resolve_session_memory",
    "POST",
    "/sessions/{sessionId}/session-memory/{key}/resolve",
    "Resolve session-memory record.",
  ),
  operation(
    "get_session_memory",
    "GET",
    "/sessions/{sessionId}/session-memory/{key}",
    "Read session-memory record.",
  ),
  operation(
    "set_session_memory",
    "POST",
    "/sessions/{sessionId}/session-memory/{key}",
    "Write session-memory note.",
    {
      body: body("SessionMemoryWrite", [
        field("body", "string", "Note content.", true),
        field("kind", '"note"', "Record kind.", false, "note"),
        field(
          "tags",
          "string[]",
          "Lowercase labels matching ^[a-z0-9][a-z0-9._-]{0,63}$; duplicates removed.",
        ),
      ]),
      examples: [{ body: { body: "Decision", kind: "note", tags: ["design"] } }],
      source: "v2/src/session-service.ts",
    },
  ),
  operation(
    "list_shared_memory",
    "GET",
    "/sessions/{sessionId}/shared-memory/{scope}",
    "List shared memory keys; scope task, project or global.",
  ),
  operation(
    "get_shared_memory",
    "GET",
    "/sessions/{sessionId}/shared-memory/{scope}/{key}",
    "Read shared memory entry; scope task, project or global.",
  ),
  operation(
    "set_shared_memory",
    "POST",
    "/sessions/{sessionId}/shared-memory/{scope}/{key}",
    "Write shared memory entry; scope task, project or global.",
    {
      body: body("SharedMemoryWrite", [field("body", "string", "Memory content.", true)]),
      examples: [{ body: { body: "Decision" } }],
      source: "v2/src/session-service.ts",
    },
  ),
  operation(
    "remove_shared_memory",
    "DELETE",
    "/sessions/{sessionId}/shared-memory/{scope}/{key}",
    "Remove shared memory entry; scope task, project or global.",
  ),
  operation(
    "get_session_logs",
    "GET",
    "/sessions/{sessionId}/logs",
    "Read retained runtime/service/sidecar logs.",
    {
      query: [
        field("scope", '"all"|"runtime"|"service"|"sidecar"', "Log scope."),
        field("name", "string", "Service or sidecar name."),
        limit,
      ],
      examples: [{ query: { scope: "all", limit: "200" } }],
      response: "SpurLogEntry[]; retained-pane failure may return 502",
    },
  ),
  operation(
    "get_session_actions",
    "GET",
    "/sessions/{sessionId}/user-actions",
    "Read session operator action log.",
    { query: [limit], examples: [{ query: { limit: "200" } }] },
  ),
  operation("get_user_actions", "GET", "/user-actions", "Read global operator action log.", {
    query: [limit],
    examples: [{ query: { limit: "200" } }],
  }),
  operation(
    "get_conversation",
    "GET",
    "/sessions/{sessionId}/conversation",
    "Read raw structured conversation including tools/reasoning/questions; optional message projection.",
    {
      query: [
        field("from", "integer", "Structured conversation entry cursor."),
        field("view", '"messages"', "Omit for complete raw history."),
        field(
          "limit",
          "integer 1..100",
          "Message projection page size; ignored in raw mode.",
          false,
          50,
        ),
      ],
      examples: [{}, { query: { from: "0", view: "messages", limit: "50" } }],
      response: "ConversationHistory | ConversationPage",
    },
  ),
  operation(
    "list_session_commands",
    "GET",
    "/sessions/{sessionId}/slash-commands",
    "Discover session slash commands.",
  ),
  operation(
    "list_subscriptions",
    "GET",
    "/sessions/{sessionId}/subscriptions",
    "Read session state subscriptions.",
  ),
  operation(
    "subscribe_session_states",
    "POST",
    "/sessions/{sessionId}/subscriptions",
    "Subscribe recipient to another session's state changes.",
    {
      body: requestBodies.subscription,
      examples: [
        { body: { targetSessionId: "example-target", states: ["waiting", "needs_input"] } },
      ],
    },
  ),
  operation(
    "remove_subscription",
    "POST",
    "/sessions/{sessionId}/subscriptions/{subscriptionId}/remove",
    "Remove session state subscription.",
  ),
  operation(
    "list_auto_ping_suppressions",
    "GET",
    "/sessions/{sessionId}/auto-ping-suppressions",
    "Read active automatic ping mutes; all=1 adds the session's mute history.",
    {
      query: [field("all", '"1"', "Include per-session mute history.", false)],
      examples: [{}, { query: { all: "1" } }],
    },
  ),
  operation(
    "mute_auto_ping",
    "POST",
    "/sessions/{sessionId}/auto-ping-suppressions/mute",
    "Mute automatic pings using the issued handle.",
    {
      body: body("AutoPingMute", [
        field("handle", "string", "Opaque issued session credential.", true),
        field("mode", '"until_change"|"for"|"forever"', "Mute mode.", true),
        field("durationMs", "number", "Mode for only: 60000 to 86400000.", false),
        field("reason", "string", "Required for for and forever.", false),
      ]),
      examples: [
        { body: { handle: "issued-handle", mode: "until_change" } },
        { body: { handle: "issued-handle", mode: "for", durationMs: 7200000, reason: "waiting" } },
        { body: { handle: "issued-handle", mode: "forever", reason: "wrong trigger" } },
      ],
    },
  ),
  operation(
    "resume_auto_ping",
    "POST",
    "/sessions/{sessionId}/auto-ping-suppressions/resume",
    "Resume muted automatic pings by handle or mute id.",
    {
      body: body("AutoPingResume", [
        field("handle", "string", "Issued handle; exclusive with suppressionId.", false),
        field("suppressionId", "string", "Mute id; exclusive with handle.", false),
      ]),
      examples: [{ body: { handle: "issued-handle" } }, { body: { suppressionId: "mute-id" } }],
    },
  ),
  operation(
    "get_artifact",
    "GET",
    "/sessions/{sessionId}/artifacts/{path}",
    "Read retained artifact bytes with original MIME and disposition.",
    {
      catchAllPathParams: ["path"],
      response:
        "Binary artifact stream; path is artifact-relative and may contain slash-separated segments.",
    },
  ),
  operation(
    "spawn_session",
    "POST",
    "/sessions",
    "Spawn session interactively; all provider/workspace/task fields supported.",
    {
      body: spawn,
      examples: [
        {
          body: {
            project: "example-project",
            prompt: "Inspect code",
            agent: "codex",
            planMode: true,
          },
        },
      ],
      status: 201,
      response:
        "SessionView; under resource admission pressure, accepts a spawning identity before launch. Healthy foreground requests wait for launch. replayed:true when answered from an existing idempotencyKey.",
    },
  ),
  operation(
    "spawn_background_session",
    "POST",
    "/sessions/background",
    "Spawn session in background; accepts identity before resource recovery and launch.",
    {
      body: body("SpawnSessionRequest", [
        ...spawn.fields,
        field(
          "backlogUrl",
          "string",
          "Require this project backlog item to be unworked. Must match an initial tracker link. Incompatible with reuseWorkspaceSessionId. An unavailable item returns 409 after any preflight-batch conflict.",
        ),
      ]),
      examples: [{ body: { project: "example-project", prompt: "Inspect code", agent: "codex" } }],
      status: 201,
      response:
        "SessionView with accepted spawning identity; durable launch intent retains that identity across daemon restart. Uncertain runtime ownership remains held. replayed:true when answered from an existing idempotencyKey.",
    },
  ),
  operation("spawn_shepherd", "POST", "/shepherd/spawn", "Spawn or reuse shepherd session.", {
    body: body("ShepherdSpawnRequest", [
      field("prompt", "string", "Task prompt override."),
      field("reportDisposition", "boolean", "Return disposition plus session.", false, false),
    ]),
    examples: [{ body: { prompt: "Inspect work", reportDisposition: true } }],
    status: 201,
  }),
  operation(
    "send_message",
    "POST",
    "/sessions/{sessionId}/send",
    "Send task/message with full queue, interrupt and attachment options.",
    {
      body: send,
      response:
        "SessionView or {sessionId,queued:true} on durable human wake admission before native resume. Success or error can carry request-local sendOutcome: queued with optional reason interrupt_guard (tail) / no_interrupt (head), sent with interrupted:boolean and optional confirmed:boolean, or unknown. Only confirmed:true proves exact native acknowledgement. Inspect unknown delivery before retrying. Older queued messages follow a direct send; submitUnconfirmedAt means receipt is unconfirmed. Queued sends return 409 before cancelling a native dialog or storing attachments while interface consent awaits a decision. A human send (origin cli or ui, no caller header) on a Codex MCP permission dialog cancels the dialog and types directly; 409 code native_prompt_active when it stays up. An unresolved handoff successor blocks predecessor relaunch, returning 409 for direct send and keeping cold input queued. Retry a 409 for an in-flight queue head without a native acknowledgement baseline after that delivery ends.",
      examples: [
        { body: { message: "Continue", queue: true } },
        {
          body: {
            message: "Inspect file",
            attachments: [{ name: "input.txt", data: "aGVsbG8=" }],
            queue: false,
            interrupt: true,
          },
        },
      ],
    },
  ),
  operation(
    "send_held_message",
    "POST",
    "/sessions/{sessionId}/send-held",
    "Durably queue plain text without interrupting a pending interface consent request.",
    {
      agentHidden: true,
      body: body("HeldSendRequest", [
        field("message", "string", "Nonblank text; slash commands are refused.", true),
        field(
          "holdForConsent",
          "string",
          "Per-destination retry key, 1–128 characters without control characters.",
          true,
        ),
      ]),
      response:
        "{sessionId,queued:true,holdForConsent} after durable acceptance. Identical retries return the receipt after drain; changed text with the same key returns 409.",
      examples: [],
    },
  ),
  operation(
    "remove_queued_message",
    "POST",
    "/sessions/{sessionId}/queue/remove",
    "Remove queued message by trimmed text. Messages behind a removed unconfirmed cold head retain native readiness and acknowledgement checks.",
    {
      body: body("QueueMessageRequest", [
        field("message", "string", "Nonblank queued message text, trimmed before lookup.", true),
      ]),
      examples: [{ body: { message: "Continue" } }],
    },
  ),
  operation(
    "flush_queued_message",
    "POST",
    "/sessions/{sessionId}/queue/flush",
    "Deliver queued message by trimmed text.",
    {
      body: body("QueueMessageRequest", [
        field("message", "string", "Nonblank queued message text, trimmed before lookup.", true),
      ]),
      examples: [{ body: { message: "Continue" } }],
    },
  ),
  operation(
    "answer_question",
    "POST",
    "/sessions/{sessionId}/answer",
    "Answer the session's pending request.",
    {
      body: body(
        "AnswerQuestionRequest",
        [
          field(
            "optionIndex",
            "nonnegative integer",
            "Zero-based option index: alone selects the Claude menu option; with menuId it must be one of request.options.",
          ),
          field("menuId", "string", "request.id of kind menu; stale id returns 409."),
          field("requestId", "string", "request.id of kind question; stale id returns 409."),
          field(
            "questionIndex",
            "nonnegative integer",
            "With requestId: request.current; another index returns 409 (reason index).",
          ),
          field("value", "string", "Single-choice question: one of its option values."),
          field("values", "string[]", "multiSelect question: 1..n unique option values of it."),
          field(
            "text",
            "string",
            "Free-text answer to any question, trimmed 1..4000 characters; on a choice question it reads as Other.",
          ),
          field(
            "challenge",
            "string",
            "request.id of kind consent; stale challenge returns 409, unreadable consent policy returns retryable 503.",
          ),
          field("decision", '"approved"|"rejected"', "Interface consent decision."),
        ],
        [
          "{optionIndex}",
          "{menuId,optionIndex}",
          "{requestId,questionIndex,value}",
          "{requestId,questionIndex,values}",
          "{requestId,questionIndex,text}",
          "{challenge,decision}",
        ],
      ),
      examples: [
        { body: { optionIndex: 0 } },
        { body: { requestId: "3f1c", questionIndex: 0, value: "yes" } },
        { body: { challenge: "9a2e", decision: "approved" } },
      ],
    },
  ),
  operation(
    "submit_launch",
    "POST",
    "/sessions/{sessionId}/launch/submit",
    "Submit a pending prompt; returns 409 for uncertain input or held text while interface consent awaits a decision.",
  ),
  operation(
    "retry_submit",
    "POST",
    "/sessions/{sessionId}/submit-failed/retry",
    "Retry failed prompt submission; returns 409 while current input is uncertain.",
  ),
  operation(
    "dismiss_submit",
    "POST",
    "/sessions/{sessionId}/submit-failed/dismiss",
    "Dismiss failed prompt submission; returns 409 while current input is uncertain.",
  ),
  operation(
    "reply_to_source",
    "POST",
    "/sessions/{sessionId}/source-reply",
    "Send reply and optional choices in the session-owned Telegram topic; preserve binding or select instance default.",
    {
      body: body("SourceReplyRequest", [
        field(
          "message",
          "string",
          "Nonblank text; nonterminal session and configured forum required; ambiguous default or unresolved allocation refuses delivery.",
          true,
        ),
        field(
          "buttons",
          "{text:string,value:string}[]",
          "At most 8 buttons; unique trimmed text 1..64 characters, trimmed value 1..200 characters.",
        ),
        field(
          "images",
          "{name:string,data:string}[]",
          "At most 4 base64 PNG/JPEG/WebP files named .png/.jpg/.jpeg/.webp, 10000000 decoded bytes total; each width+height at most 10000, side ratio at most 20. Sent as photos before the text.",
        ),
      ]),
      examples: [
        { body: { message: "Choose", buttons: [{ text: "Continue", value: "continue" }] } },
        {
          body: {
            message: "Screenshot",
            images: [
              {
                name: "shot.png",
                data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
              },
            ],
          },
        },
      ],
      response: "SourceReplyResponse",
    },
  ),
  operation(
    "get_source_info",
    "GET",
    "/sessions/{sessionId}/source-info",
    "Read existing canonical Telegram topic and cached bot identity without allocating.",
    {
      query: [
        field("diagnostics", '"1"', "Redacted routing diagnostics; omit for topic identity."),
      ],
      response: "SourceInfoResponse by default; SourceInfoDiagnostics when diagnostics=1.",
    },
  ),
  operation(
    "enable_source_poll",
    "POST",
    "/sessions/{sessionId}/source-poll-enable",
    "Clear source polling suppression for session.",
  ),
  operation(
    "settle_source_allocation",
    "POST",
    "/sessions/{sessionId}/source-settle",
    "Human only: clear an unresolved (creating or unknown) Telegram topic allocation so the next notice creates one fresh topic; refused when a topic receipt exists for the session.",
    { response: "SourceSettleResponse" },
  ),
  operation(
    "wake_session",
    "POST",
    "/sessions/{sessionId}/wake",
    "Schedule, update or dispatch structured wake.",
    {
      body: requestBodies.wake,
      examples: [
        { body: { delayMs: 60000, message: "Continue" } },
        { body: { at: "2099-01-01T00:00:00.000Z", message: "Continue" } },
        { body: { intervalMs: 60000, stopCondition: "Task complete", message: "Continue" } },
        { body: { dailyAt: ["09:00"], stopCondition: "Task complete", message: "Continue" } },
        { body: { target: "interval", message: "Updated reminder" } },
        { body: { target: "scheduled", dispatch: true } },
      ],
    },
  ),
  operation(
    "cancel_wake",
    "POST",
    "/sessions/{sessionId}/wake/cancel",
    "Cancel scheduled/repeating wakes.",
  ),
  operation(
    "mark_session_opened",
    "POST",
    "/sessions/{sessionId}/opened",
    "Mark session as opened.",
  ),
  operation(
    "pause_session",
    "POST",
    "/sessions/{sessionId}/pause",
    "Pause session. An unresolved handoff successor cannot be paused.",
  ),
  operation(
    "clear_session_rate_limit",
    "POST",
    "/sessions/{sessionId}/rate-limit/clear",
    "Clear a live session's stale rate limit after checking provider quota; a managed session reads its account usage, which must start after the limit.",
    {
      body: body("RateLimitClearRequest", [
        field("force", "boolean", "Skip provider quota check.", false, false),
      ]),
      examples: [{ body: {} }, { body: { force: true } }],
      response: "RateLimitClearResult",
    },
  ),
  operation(
    "list_snapshots",
    "GET",
    "/sessions/{sessionId}/snapshots",
    "List work snapshot metadata, ascending by version unless order=desc; works for archived sessions.",
    {
      query: [
        field("order", "string", "asc or desc.", false, "asc"),
        field("limit", "integer", "Versions to return, 1..100; omitted returns all.", false),
        field("before", "integer", "Exclusive upper version bound.", false),
        field("after", "integer", "Exclusive lower version bound.", false),
      ],
      examples: [
        { pathParams: { sessionId: "example-sessionId" }, query: { order: "desc", limit: "5" } },
      ],
      response:
        "WorkSnapshotMeta[]; content omitted; invalid query 400. A session with taskDataVersion 1 lists published snapshots of its task, any author.",
      source: "v2/src/snapshots.ts",
    },
  ),
  operation(
    "write_snapshot",
    "POST",
    "/sessions/{sessionId}/snapshots",
    "Store a full Markdown work snapshot as the next version; Spur fills metadata.",
    {
      body: requestBodies.snapshot,
      examples: [
        { body: { content: "# Now\nWorking" } },
        { body: { content: "# Done", final: true } },
      ],
      response: "WorkSnapshotMeta of the stored version.",
      extraResponses: [
        {
          status: 413,
          contentType: "application/json",
          description:
            "snapshot_too_large: {code,limitBytes,actualBytes,error}; content exceeds projects.<id>.snapshots.maxBytes.",
        },
      ],
      source: "v2/src/snapshots.ts",
    },
  ),
  operation(
    "get_snapshot",
    "GET",
    "/sessions/{sessionId}/snapshots/{version}",
    "Read one work snapshot with freshness; version is a positive integer or latest; works for archived sessions.",
    {
      query: [field("includeDone", "string", "1 adds the completed ToDo items as done.", false)],
      examples: [{ pathParams: { sessionId: "example-sessionId", version: "latest" } }],
      response:
        "WorkSnapshotRead: WorkSnapshot with content plus freshness {ageSeconds,activitySince,commitsSince,stale}; 404 when no published snapshot matches.",
      source: "v2/src/snapshots.ts",
    },
  ),
  operation(
    "get_latest_snapshots_by_link",
    "GET",
    "/snapshots/latest",
    "Latest snapshot of every session whose links match, newest first, for live, completed and archived sessions.",
    {
      query: [
        field("link", "string[]", "Repeatable S5 link label or label=URL; all must match.", true),
        field("includeDone", "string", "1 adds the completed ToDo items as done.", false),
      ],
      examples: [{ query: { link: "pr=https://example.com/pull/42" } }],
      response:
        "LatestSnapshotEntry[] {sessionId,status,state,snapshot: WorkSnapshotRead}; state is last observed, null when never observed; no link 400.",
      source: "v2/src/snapshots.ts",
    },
  ),
  operation(
    "get_closeout",
    "GET",
    "/sessions/{sessionId}/closeout",
    "Read a closeout archive manifest written by complete (latest unless version is given); works for live, completed and archived sessions.",
    {
      query: [
        field("version", "integer", "Archive version, a positive integer; default latest.", false),
      ],
      examples: [{ pathParams: { sessionId: "example-sessionId" }, query: { version: "1" } }],
      response:
        "CloseoutManifest {version,sessionId,project,completedAt,links,snapshotVersion,headSha,files,skipped,missingRoots,error?,expiredAt?,versions}; versions lists every archive version ascending; 404 when none or unknown version; 400 invalid version; 500 closeout_corrupt.",
      source: "v2/src/closeout-archive.ts",
    },
  ),
  operation(
    "get_closeout_file",
    "GET",
    "/sessions/{sessionId}/closeout/files/{path}",
    "Download one archived file as an attachment.",
    {
      query: [
        field("version", "integer", "Archive version, a positive integer; default latest.", false),
      ],
      catchAllPathParams: ["path"],
      examples: [{ pathParams: { sessionId: "example-sessionId", path: "work/notes.md" } }],
      response:
        "Binary stream; path is <root>/<relative path> with root artifacts, work or workspace; 404 for unknown, expired or unsafe paths.",
      source: "v2/src/closeout-archive.ts",
    },
  ),
  operation(
    "list_closeouts",
    "GET",
    "/closeouts",
    "Latest closeout archive of every session whose links match, newest first, for live, completed and archived sessions.",
    {
      query: [
        field("link", "string[]", "Repeatable S5 link label or label=URL; all must match.", true),
      ],
      examples: [{ query: { link: "pr=https://example.com/pull/42" } }],
      response: "CloseoutEntry[] {sessionId,status,manifest incl. versions}; no link 400.",
      source: "v2/src/closeout-archive.ts",
    },
  ),
  operation("list_tasks", "GET", "/tasks", "List a project's tasks, newest first, by cursor.", {
    query: [
      field("project", "string", "Configured, Shepherd, page or bootstrap project ID.", true),
      field("limit", "integer 1..100", "Page size.", false, 50),
      field("cursor", "string", "nextCursor of the previous page."),
    ],
    examples: [{ query: { project: "api", limit: "20" } }],
    response: `{tasks:TaskView[] newest first,nextCursor?:string}. ${taskViewResponse}`,
    source: "v2/src/tasks.ts",
  }),
  operation("create_task", "POST", "/tasks", "Create a task in the project's initial status.", {
    body: body("CreateTaskRequest", [
      field("project", "string", "Configured, Shepherd, page or bootstrap project ID.", true),
      field("title", "string", "1..200 chars after trim.", true),
      taskDescription,
      taskPriority,
      taskLinks,
      taskAssigned,
      taskDependsOn,
      taskPaused,
    ]),
    status: 201,
    examples: [{ body: { project: "api", title: "Fix login redirect", priority: "high" } }],
    response: `{task:TaskView}. Assigned creates: ${taskWriteAuth} ${taskViewResponse}`,
    source: "v2/src/tasks.ts",
  }),
  operation(
    "list_task_queue",
    "GET",
    "/tasks/{project}/queue",
    "Read rank, dispatch state and history.",
    {
      query: [
        field("limit", "integer 1..200", "Page size.", false, 50),
        field("cursor", "string", "Cursor from previous page."),
      ],
      response:
        "{rows,selectedNext,observations,occurrences,nextCursor?}. 409 queue_conflict for stale rank cursor.",
      source: "v2/src/task-dispatcher.ts",
    },
  ),
  operation(
    "get_task_queue_policy",
    "GET",
    "/tasks/{project}/queue/policy",
    "Read the dispatch policy.",
    {
      response: taskQueuePolicyResponse,
      source: "v2/src/task-dispatcher.ts",
    },
  ),
  operation(
    "set_task_queue_policy",
    "PUT",
    "/tasks/{project}/queue/policy",
    "Replace the policy in shadow.",
    {
      body: body("TaskQueuePolicyWrite", [
        taskExpectedRevision,
        field("order", '"priority"|"oldest"', "Queue ordering.", false, "priority"),
        field(
          "agingIntervalSeconds",
          "integer 60..2592000",
          "Priority aging interval; absent disables aging.",
        ),
        field(
          "rules",
          "QueueRule[]",
          "At most 32 rules. Each identifies allowed statuses, ordered agent ids and a create, status_entry or interval trigger.",
          true,
        ),
      ]),
      response: `{policy}. ${taskOperatorAuth}`,
      source: "v2/src/task-dispatcher.ts",
      examples: [],
      agentHidden: true,
    },
  ),
  operation(
    "preview_task_queue",
    "POST",
    "/tasks/{project}/queue/preview",
    "Preview one policy revision.",
    {
      body: body("TaskQueueRevision", [taskExpectedRevision]),
      response: `{previewId,revision,selectedNext}. ${taskOperatorAuth}`,
      source: "v2/src/task-dispatcher.ts",
      examples: [],
      agentHidden: true,
    },
  ),
  operation(
    "activate_task_queue",
    "POST",
    "/tasks/{project}/queue/activate",
    "Start a live epoch for a reviewed policy.",
    {
      body: body("TaskQueueActivation", [
        taskExpectedRevision,
        field("previewId", "string", "Unused preview for this policy revision.", true),
        field(
          "trustedControlPlaneAttested",
          "true",
          "The operator attests that the legacy control plane is confined to trusted callers.",
          true,
        ),
      ]),
      response: `{revision,epoch,activatedAt}. ${taskOperatorAuth}`,
      source: "v2/src/task-dispatcher.ts",
      examples: [],
      agentHidden: true,
    },
  ),
  operation(
    "disable_task_queue",
    "POST",
    "/tasks/{project}/queue/disable",
    "Stop new dispatches from the live epoch.",
    {
      body: body("TaskQueueRevision", [taskExpectedRevision]),
      response: `{revision}. ${taskOperatorAuth}`,
      source: "v2/src/task-dispatcher.ts",
      examples: [],
      agentHidden: true,
    },
  ),
  operation(
    "set_task_queue_order",
    "PUT",
    "/tasks/{project}/{taskId}/queue-order",
    "Promote a task or clear its promotion.",
    {
      body: body("TaskQueueOrder", [
        taskExpectedRevision,
        field("promoted", "boolean", "Whether to promote the task.", true),
      ]),
      response: `{taskId,promoted,revision}. ${taskOperatorAuth}`,
      source: "v2/src/task-dispatcher.ts",
      examples: [],
      agentHidden: true,
    },
  ),
  operation(
    "set_task_queue_enrollment",
    "PUT",
    "/tasks/{project}/{taskId}/queue-enrollment",
    "Enroll a task for future dispatch or clear enrollment.",
    {
      body: body("TaskQueueEnrollment", [
        taskExpectedRevision,
        field("enrolled", "boolean", "Whether to enroll the task.", true),
      ]),
      response: `{taskId,enrolled,revision}. ${taskOperatorAuth}`,
      source: "v2/src/task-dispatcher.ts",
      examples: [],
      agentHidden: true,
    },
  ),
  operation(
    "assign_task",
    "PUT",
    "/tasks/{project}/{taskId}/assignee",
    "Assign one project member or agent, or clear assignment.",
    {
      body: body("TaskAssigneeWrite", [
        taskExpectedRevision,
        field(
          "assignee",
          'null|{kind:"agent"|"member",id:string}',
          "Scoped assignee. Null clears.",
          true,
        ),
      ]),
      response: `{task:TaskView}. Verified operator or original task worker bearer required. ${taskViewResponse}`,
      source: "v2/src/tasks.ts",
      examples: [],
      agentHidden: true,
    },
  ),
  operation(
    "list_my_tasks",
    "GET",
    "/tasks/{project}/assigned-to-me",
    "List tasks assigned to the verified project member.",
    {
      query: [
        field("limit", "integer 1..100", "Page size.", false, 50),
        field("cursor", "string", "Cursor from previous page."),
      ],
      response: `{tasks:TaskView[],nextCursor?}. Verified member bearer required. ${taskViewResponse}`,
      source: "v2/src/tasks.ts",
      examples: [],
      agentHidden: true,
    },
  ),
  operation(
    "list_task_statuses",
    "GET",
    "/tasks/{project}/statuses",
    "Read the project's effective task status set: custom if stored, else the built-in default.",
    {
      examples: [{ pathParams: { project: "api" } }],
      response: taskStatusSetResponse,
      source: "v2/src/tasks.ts",
    },
  ),
  operation(
    "replace_task_statuses",
    "POST",
    "/tasks/{project}/statuses",
    "Replace the project's task status set; rejected while a task or an agent ON DONE rule uses a removed status.",
    {
      body: body("ReplaceTaskStatusesRequest", [
        field(
          "expectedRevision",
          "integer",
          "Write only at this revision; 0 = no custom set yet.",
          true,
        ),
        field(
          "statuses",
          "{id:string,name:string,color?:string,order:number}[]",
          "1..50; id ^[a-zA-Z0-9_-]{1,64}$ unique; name 1..64; color #rrggbb; order unique integer.",
          true,
        ),
        field("initialStatus", "string", "Status id for new tasks; not final.", true),
        field("finalStatuses", "string[]", "One or more status ids.", true),
      ]),
      examples: [
        {
          pathParams: { project: "api" },
          body: {
            expectedRevision: 0,
            statuses: [
              { id: "todo", name: "To do", order: 1 },
              { id: "done", name: "Done", color: "#22aa55", order: 2 },
            ],
            initialStatus: "todo",
            finalStatuses: ["done"],
          },
        },
      ],
      response: taskStatusSetResponse,
      source: "v2/src/tasks.ts",
    },
  ),
  operation(
    "list_task_agents",
    "GET",
    "/tasks/{project}/agents",
    "List the project's agent definitions by id.",
    {
      examples: [{ pathParams: { project: "api" } }],
      response: `{project,agents:AgentDefinitionView[]}. ${agentDefinitionResponse}`,
      source: "v2/src/task-agents.ts",
    },
  ),
  operation(
    "get_task_agent",
    "GET",
    "/tasks/{project}/agents/{agentId}",
    "Read one agent definition.",
    {
      examples: [{ pathParams: { project: "api", agentId: "dev" } }],
      response: `{agent:AgentDefinitionView}; unknown id 404 agent_not_found. ${agentDefinitionResponse}`,
      source: "v2/src/task-agents.ts",
    },
  ),
  operation(
    "put_task_agent",
    "PUT",
    "/tasks/{project}/agents/{agentId}",
    "Create or replace an agent definition under a revision check.",
    {
      body: body("PutTaskAgentRequest", [
        field(
          "expectedRevision",
          "integer",
          "Write only at this revision; 0 creates; 409 revision_conflict otherwise.",
          true,
        ),
        field("name", "string", "1..64 non-blank characters.", true),
        field("runtime", '"claude"|"codex"|"cursor"|"opencode"', "Session agent runtime.", true),
        field("model", "string", "1..128 characters, no whitespace; checked at run."),
        field("mode", "string", "Session mode name, 1..64 characters; checked at run."),
        field(
          "prompt",
          "string",
          "1..20000 characters; placeholders {{project}} {{taskId}} {{taskTitle}} {{taskStatus}} {{taskDescription}} only.",
          true,
        ),
        field("readOnly", "boolean", "Spawn with restrictWrites.", false, false),
        field("maxCopies", "integer 1..50", "Live copies across the project.", false, 1),
        field(
          "onDone",
          "{from:string,to:string}[]",
          "0..50 ON DONE rules; from unique, from != to, both in the status set.",
        ),
      ]),
      status: 201,
      examples: [
        {
          pathParams: { project: "api", agentId: "dev" },
          body: {
            expectedRevision: 0,
            name: "Developer",
            runtime: "claude",
            prompt: "Implement task {{taskId}}: {{taskTitle}}",
            onDone: [{ from: "in_progress", to: "review" }],
          },
        },
      ],
      response: `{agent:AgentDefinitionView}; 201 created, 200 replaced; 400 invalid_agent {reason}. ${agentDefinitionResponse}`,
      source: "v2/src/task-agents.ts",
    },
  ),
  operation(
    "delete_task_agent",
    "DELETE",
    "/tasks/{project}/agents/{agentId}",
    "Delete an agent definition under a revision check; started runs keep their snapshot.",
    {
      query: [field("expectedRevision", "positive integer", "Current definition revision.", true)],
      examples: [
        { pathParams: { project: "api", agentId: "dev" }, query: { expectedRevision: "2" } },
      ],
      response:
        "{project,id,deleted:true}; unknown id 404 agent_not_found; stale revision 409 revision_conflict. 503 task_store_busy when the task store is locked; retry.",
      source: "v2/src/task-agents.ts",
    },
  ),
  operation(
    "run_task_agent",
    "POST",
    "/tasks/{project}/{taskId}/runs",
    "Start a background session bound to the task from an agent definition.",
    {
      body: body("RunTaskAgentRequest", [
        field("agent", "string", "Agent definition id.", true),
        field(
          "idempotencyKey",
          "string",
          "1..128 characters, no control characters; repeats replay the same run and session.",
        ),
      ]),
      status: 201,
      examples: [{ pathParams: { project: "api", taskId: "12" }, body: { agent: "dev" } }],
      response:
        "{run:TaskRunView,session:SessionView,replayed?:true}. TaskRunView {project,runId,taskId,agentId,agentRevision,fromStatus,onDoneTo:string|null,requestKey:string|null,sessionId:string|null,createdAt}. 404 task_not_found|agent_not_found; 409 copy_limit_reached {agent,limit,sessions} or run_key_conflict {runId}; spawn errors as spawn_background_session. 503 task_store_busy when the task store is locked; retry.",
      source: "v2/src/task-agents.ts",
    },
  ),
  operation("get_task", "GET", "/tasks/{project}/{taskId}", "Read one task.", {
    examples: [{ pathParams: { project: "api", taskId: "12" } }],
    response: `{task:TaskView}. ${taskViewResponse}`,
    source: "v2/src/tasks.ts",
  }),
  operation(
    "update_task",
    "PATCH",
    "/tasks/{project}/{taskId}",
    `Edit task fields under a revision check. ${taskWriteAuth}`,
    {
      body: body("UpdateTaskRequest", [
        taskExpectedRevision,
        field("title", "string", "1..200 chars after trim."),
        taskDescription,
        taskPriority,
        taskLinks,
        taskAssigned,
        taskDependsOn,
        taskPaused,
      ]),
      examples: [
        {
          pathParams: { project: "api", taskId: "12" },
          body: { expectedRevision: 3, title: "Fix login redirect on Safari" },
        },
      ],
      response: `{task:TaskView}. ${taskViewResponse}`,
      source: "v2/src/tasks.ts",
    },
  ),
  operation(
    "change_task_status",
    "POST",
    "/tasks/{project}/{taskId}/status",
    `Move a task to a status in the project's effective set. ${taskWriteAuth}`,
    {
      body: body("ChangeTaskStatusRequest", [
        taskExpectedRevision,
        field("status", "string", "Status id in the effective set.", true),
      ]),
      examples: [
        {
          pathParams: { project: "api", taskId: "12" },
          body: { expectedRevision: 3, status: "review" },
        },
      ],
      response: `{task:TaskView}. ${taskViewResponse}`,
      source: "v2/src/tasks.ts",
    },
  ),
  operation(
    "update_task_retention",
    "PATCH",
    "/tasks/{project}/{taskId}/retention",
    "Archive a final task, clear its archive, or set its automatic history retention period.",
    {
      body: body("UpdateTaskRetentionRequest", [
        taskExpectedRevision,
        field("archived", "boolean", "True requires a final status; false clears the archive."),
        field(
          "retentionDays",
          "integer|null",
          "Positive safe integer; null disables automatic history expiry.",
        ),
      ]),
      examples: [],
      response: `{task:TaskView}. CLI or UI origin without a session caller required. Protected projects require a verified operator bearer. Archiving retires unsent queue work. 409 task_not_final or revision_conflict. ${taskViewResponse}`,
      agentHidden: true,
      source: "v2/src/tasks.ts",
    },
  ),
  operation(
    "cleanup_task_history",
    "POST",
    "/tasks/{project}/{taskId}/cleanup",
    "Preview cleanup of an archived final task's automatic agent history.",
    {
      body: body("TaskCleanupRequest", [
        field(
          "apply",
          "string",
          "Preview token; applying requires CLI or UI origin without a session caller.",
        ),
      ]),
      examples: [{ pathParams: { project: "api", taskId: "12" }, body: {} }],
      response:
        "Preview {token,candidates,candidateBytes,skipped,more}; apply {removed,removedBytes,skipped,errors,more}. Files have deskId, artifactId and bytes; issues have deskId, optional artifactId and reason. 409 task_not_archived or cleanup_preview_changed.",
      source: "v2/src/task-retention.ts",
    },
  ),
  operation(
    "list_task_snapshots",
    "GET",
    "/tasks/{project}/{taskId}/snapshots",
    "List published task snapshots and read-only snapshots of older sessions, newest first.",
    {
      query: [field("limit", "integer 1..100", "Entries to return.", false, 50)],
      examples: [{ pathParams: { project: "api", taskId: "12" }, query: { limit: "20" } }],
      response:
        '{snapshots:(WorkSnapshotMeta & {source:"task"|"session"})[],truncated:boolean}; content omitted, read it through the entry\'s session; invalid query 400; unknown project or task 404; corrupt canonical snapshot 500.',
      source: "v2/src/snapshots.ts",
    },
  ),
  operation(
    "get_task_todo",
    "GET",
    "/tasks/{project}/{taskId}/todo",
    "Read every ToDo item of the task across its sessions: the shared ledger plus read-only ledgers of sessions from before tasks owned data.",
    {
      examples: [{ pathParams: { project: "api", taskId: "12" } }],
      response:
        '{project,taskId,sources:{sessionId,kind:"task"|"session",revision:string|null}[],items:(TodoItemProjection & {sessionId})[]}; unreadable older ledger: revision null, items omitted; unknown project or task 404.',
      source: "v2/src/todo.ts",
    },
  ),
  operation(
    "list_task_journal",
    "GET",
    "/tasks/{project}/{taskId}/journal",
    "Read a task's journal oldest first.",
    {
      query: [
        field("after", "non-negative integer", "Exclusive sequence bound."),
        field("limit", "integer 1..200", "Page size.", false, 100),
      ],
      examples: [{ pathParams: { project: "api", taskId: "12" }, query: { after: "4" } }],
      response:
        "{entries:{seq,at,kind,sessionId,details}[],nextAfter?:number}. Invalid query 400; unknown project or task 404.",
      source: "v2/src/tasks.ts",
    },
  ),
  operation(
    "append_task_note",
    "POST",
    "/tasks/{project}/{taskId}/journal",
    "Append a note to a task's journal.",
    {
      body: body("AppendTaskNoteRequest", [
        field("text", "string", "1..4000 characters, nonblank.", true),
        field("sessionId", "string", "Author session id."),
      ]),
      status: 201,
      examples: [
        { pathParams: { project: "api", taskId: "12" }, body: { text: "Verify the staging task" } },
      ],
      response: "{entry:{seq,at,kind,sessionId,details}}.",
      source: "v2/src/tasks.ts",
    },
  ),
  operation(
    "get_task_knowledge",
    "GET",
    "/tasks/{project}/{taskId}/knowledge",
    "Read a task's knowledge.",
    {
      query: [field("revision", "non-negative integer", "Revision to read; default current.")],
      examples: [{ pathParams: { project: "api", taskId: "12" } }],
      response:
        "{project,taskId,revision,at,sessionId,content}; revision 0 is empty; unknown revision 404 knowledge_not_found.",
      source: "v2/src/tasks.ts",
    },
  ),
  operation(
    "put_task_knowledge",
    "PUT",
    "/tasks/{project}/{taskId}/knowledge",
    "Replace task knowledge under a revision check.",
    {
      body: body("PutTaskKnowledgeRequest", [
        field("expectedRevision", "non-negative integer", "Write only at this revision.", true),
        field("content", "string", "Up to 65536 UTF-8 bytes.", true),
        field("sessionId", "string", "Author session id."),
      ]),
      examples: [
        {
          pathParams: { project: "api", taskId: "12" },
          body: { expectedRevision: 0, content: "## Decisions" },
        },
      ],
      response:
        "{project,taskId,revision,at,sessionId,content}; revision mismatch 409 revision_conflict.",
      source: "v2/src/tasks.ts",
    },
  ),
  operation(
    "list_task_artifacts",
    "GET",
    "/tasks/{project}/{taskId}/artifacts",
    "List artifacts from the task's bound desks.",
    {
      examples: [{ pathParams: { project: "api", taskId: "12" } }],
      response: "{artifacts:(SessionArtifact & {deskId:string})[],truncated:boolean}.",
      source: "v2/src/session-service.ts",
    },
  ),
  operation(
    "get_task_artifact",
    "GET",
    "/tasks/{project}/{taskId}/artifacts/{deskId}/{path}",
    "Read a bound desk's artifact.",
    {
      catchAllPathParams: ["path"],
      examples: [
        { pathParams: { project: "api", taskId: "12", deskId: "api-abcd", path: "report.txt" } },
      ],
      response:
        "Binary artifact stream with the session artifact headers; unbound desk or unknown path 404.",
      source: "v2/src/session-artifacts.ts",
    },
  ),
  operation(
    "get_task_status",
    "GET",
    "/sessions/{sessionId}/task-status",
    "Read the retained task revision and current declaration.",
    { response: taskStatusResponse, source: "v2/src/task-status.ts" },
  ),
  operation(
    "set_task_status",
    "POST",
    "/sessions/{sessionId}/task-status",
    "Declare or clear task status; questions and consent deliver through Telegram binding/default. Agent-only: matching caller-session header required; operator MCP returns 403 task_status_forbidden.",
    {
      body: requestBodies.taskStatus,
      response: taskStatusResponse,
      source: "v2/src/task-status.ts",
      examples: [
        { body: { state: "completed", revision: 0, agentLaunchId: "current-launch-id" } },
        {
          body: {
            state: "needs_input",
            revision: 0,
            agentLaunchId: "current-launch-id",
            questions: [{ question: "Deployment needs your approval. Deploy to production now?" }],
          },
        },
        { body: { state: "clear", revision: 0, agentLaunchId: "current-launch-id" } },
      ],
    },
  ),
  operation(
    "get_todo",
    "GET",
    "/sessions/{sessionId}/todo",
    "Read authoritative session task ledger; works for archived sessions.",
  ),
  operation(
    "mutate_todo",
    "POST",
    "/sessions/{sessionId}/todo",
    "Add, finish, cancel, hold or resume task ledger item.",
    {
      body: requestBodies.todo,
      examples: [
        { body: { action: "add", text: "Inspect code", reason: "Task" } },
        { body: { action: "complete", itemId: "example-item", reason: "Verified" } },
        { body: { action: "cancel", itemId: "example-item", reason: "Superseded" } },
        {
          body: {
            action: "hold",
            itemId: "example-item",
            reason: "Await access",
            blocker: "human",
            requiredHumanAction: "Grant access",
          },
        },
        {
          body: {
            action: "hold",
            itemId: "example-item",
            reason: "Await dependency",
            blocker: "external",
          },
        },
        { body: { action: "resume", itemId: "example-item" } },
      ],
    },
  ),
  operation(
    "complete_session",
    "POST",
    "/sessions/{sessionId}/complete",
    "Complete session or desk with explicit PR disposition and owned Telegram topic cleanup. An unresolved handoff successor requires confirmed runtime exit.",
    {
      body: requestBodies.complete,
      examples: [
        { body: { scope: "session", prAction: "leave_open" } },
        { body: { scope: "desk", prAction: "leave_open" } },
      ],
    },
  ),
  operation(
    "self_destruct_session",
    "POST",
    "/sessions/{sessionId}/self-destruct",
    "Perform session self-destruction. An unresolved handoff successor requires confirmed runtime exit.",
  ),
  operation(
    "kill_session",
    "POST",
    "/sessions/{sessionId}/kill",
    "Terminate session runtime and attempt owned Telegram topic deletion. An unresolved handoff successor requires confirmed runtime exit, including with force.",
    {
      body: requestBodies.kill,
      examples: [{ body: { force: true, prAction: "leave_open" } }],
    },
  ),
  operation(
    "restore_session",
    "POST",
    "/sessions/{sessionId}/restore",
    "Restore stopped session runtime. Inspect an interrupted prelaunch successor even on a busy task worktree. An unresolved successor blocks predecessor activation. Recover an abandoned handoff through its predecessor.",
    { body: restore, examples: [{ body: { force: false, overrideTokenBudget: false } }] },
  ),
  operation(
    "reopen_session",
    "POST",
    "/sessions/{sessionId}/reopen",
    "Reopen a completed session. Recover an abandoned handoff through its predecessor.",
    { body: restore, examples: [{ body: { force: false } }] },
  ),
  operation(
    "handoff_session",
    "POST",
    "/sessions/{sessionId}/handoff",
    "Hand task to another provider with its own Telegram topic via retained source/default. Successful handoff cancels existing predecessor wakes. An unresolved allocation or successor blocks retry. A Codex refusal in a native turn error qualifies as stalled.",
    {
      body: requestBodies.handoff,
      examples: [{ body: { agent: "codex", notes: "Continue task" } }],
      response:
        "Successor SessionView with movedTodoItems; replayed:true when answered from an existing idempotencyKey.",
    },
  ),
  operation(
    "respawn_session",
    "POST",
    "/sessions/{sessionId}/respawn",
    "Create replacement session with provider and attachment options. Recover an abandoned handoff through its predecessor.",
    {
      body: requestBodies.respawn,
      examples: [{ body: { prompt: "Continue", agent: "codex", forceKillSource: false } }],
    },
  ),
  operation(
    "switch_session_auth",
    "POST",
    "/sessions/{sessionId}/switch-auth",
    "Select managed authorization for the next request without restarting the agent.",
    {
      body: body("SwitchAuthRequest", [
        field("accountId", "string|null", "Saved account ID or null for Auto.", true),
      ]),
      examples: [{ body: { accountId: "example-account" } }],
    },
  ),
  operation(
    "rename_session_branch",
    "POST",
    "/sessions/{sessionId}/branch/rename",
    "CLI-only branch rename or same-name checkout adoption; caller must match target or be an operator without a caller header.",
    {
      body: body("SessionBranchRenameRequest", [
        field("name", "string", "Nonempty branch name matching project policy.", true),
        field("project", "string", "Target session project.", true),
        field("cwdRoot", "string", "Canonical caller Git checkout root.", true),
      ]),
      response: "SessionView",
      agentHidden: true,
      examples: [],
    },
  ),
  operation(
    "update_session_slots",
    "POST",
    "/sessions/{sessionId}/slots",
    "Update title, links and tags.",
    {
      body: requestBodies.slots,
      examples: [
        {
          body: {
            title: "Inspect task",
            source: "agent",
            links: [{ label: "pr", url: "https://github.com/example/repo/pull/1" }],
            tags: ["feature"],
          },
        },
      ],
    },
  ),
  operation(
    "start_sidecar",
    "POST",
    "/sessions/{sessionId}/sidecars/{sidecarName}/start",
    "Start configured sidecar.",
    {
      body: body("StartSidecarRequest", [
        field("callerSidecarName", "string", "Parent sidecar name for nested start."),
        field("callerSidecarDepth", "number", "Parent sidecar nesting depth."),
        field("clearPort", "integer", "Explicit occupied port to clear; ownership rules apply."),
      ]),
      examples: [{ body: {} }],
    },
  ),
  operation(
    "stop_sidecar",
    "POST",
    "/sessions/{sessionId}/sidecars/{sidecarName}/stop",
    "Stop configured sidecar.",
  ),
  operation(
    "sweep_sidecars",
    "POST",
    "/sidecars/sweep",
    "Inspect or reap leaked sidecar processes.",
    {
      body: body("SweepSidecarsRequest", [
        field("reap", "boolean", "Kill eligible leaked processes.", false, false),
      ]),
      examples: [{ body: { reap: false } }, { body: { reap: true } }],
    },
  ),
  operation("list_services", "GET", "/sessions/{sessionId}/services", "List session services."),
  operation(
    "get_service",
    "GET",
    "/sessions/{sessionId}/services/{serviceId}",
    "Read service state.",
  ),
  operation(
    "run_service",
    "POST",
    "/sessions/{sessionId}/services/{serviceId}/run",
    "Run session service command.",
    {
      body: body("RunServiceRequest", [
        field("command", "string", "Command to run.", true),
        field("cwd", "string", "Working directory.", true),
        field("port", "number", "Service port override."),
      ]),
      examples: [{ body: { command: "pnpm dev", cwd: "." } }],
    },
  ),
  operation(
    "list_store_docs",
    "GET",
    "/stores/{store}/docs/{collection}",
    "List store documents ordered by id; store is page:<id> or session:<sid>.",
    {
      query: [storeLimit, field("startAfter", "string", "Document id cursor.")],
      examples: [{ query: { limit: "20" } }],
      response: "{docs:StoreDoc[]}",
      source: "v2/src/stores.ts",
      extraResponses: [storeTooLarge],
    },
  ),
  operation(
    "add_store_doc",
    "POST",
    "/stores/{store}/docs/{collection}",
    "Add a document with a generated id; _actions rejected.",
    {
      body: body("StoreWriteRequest", [storeData]),
      examples: [{ body: { data: { title: "Dune" } } }],
      response: "StoreDoc",
      status: 201,
      source: "v2/src/stores.ts",
      extraResponses: [storeTooLarge],
    },
  ),
  operation(
    "get_store_doc",
    "GET",
    "/stores/{store}/docs/{collection}/{docId}",
    "Read one store document.",
    { response: "StoreDoc", source: "v2/src/stores.ts" },
  ),
  operation(
    "set_store_doc",
    "POST",
    "/stores/{store}/docs/{collection}/{docId}",
    "Create or replace a store document; expectedRev mismatch conflicts.",
    {
      body: body("StoreWriteRequest", [storeData, storeExpectedRev]),
      examples: [
        { body: { data: { title: "Dune" } } },
        { body: { data: { n: 1 }, expectedRev: 0 } },
      ],
      response: "StoreDoc",
      source: "v2/src/stores.ts",
      extraResponses: [storeTooLarge],
    },
  ),
  operation(
    "update_store_doc",
    "PATCH",
    "/stores/{store}/docs/{collection}/{docId}",
    "Merge-patch a store document (RFC 7386; null removes a key).",
    {
      body: body("StoreWriteRequest", [storeData, storeExpectedRev]),
      examples: [{ body: { data: { watched: true } } }],
      response: "StoreDoc",
      source: "v2/src/stores.ts",
      extraResponses: [storeTooLarge],
    },
  ),
  operation(
    "delete_store_doc",
    "DELETE",
    "/stores/{store}/docs/{collection}/{docId}",
    "Delete a store document.",
    {
      query: [field("expectedRev", "integer", "Delete only at this revision.")],
      response: "{deleted:true}",
      source: "v2/src/stores.ts",
    },
  ),
  operation(
    "query_store_docs",
    "POST",
    "/stores/{store}/query/{collection}",
    "Query store documents with where/orderBy/limit/startAfter.",
    {
      body: body("StoreQuery", [
        field(
          "where",
          '{field:string,op:"=="|"!="|"<"|"<="|">"|">="|"in"|"contains",value:unknown}[]',
          "At most 8 clauses; field is a dotted path into data.",
        ),
        field("orderBy", '{field:string,direction?:"asc"|"desc"}', "Sort field; ties by id."),
        storeLimit,
        field("startAfter", "string", "Document id cursor."),
      ]),
      examples: [{ body: { where: [{ field: "watched", op: "==", value: false }], limit: 20 } }],
      response: "{docs:StoreDoc[]}",
      source: "v2/src/stores.ts",
    },
  ),
  operation(
    "list_store_changes",
    "GET",
    "/stores/{store}/changes",
    "Read store change rows after a sequence cursor; reset:true means refetch.",
    {
      query: [
        field("since", "integer", "Last seen change seq.", false, 0),
        field("limit", "integer 1..500", "Page size.", false, 500),
      ],
      examples: [{ query: { since: "0" } }],
      response: "{changes:{seq,collection,id,op,rev}[],lastSeq:number,reset?:true}",
      source: "v2/src/stores.ts",
    },
  ),
  operation(
    "send_store_agent",
    "POST",
    "/stores/{store}/agent/send",
    "Queue a message to the store's agent; a page agent spawns or recovers on demand.",
    {
      body: body("StoreAgentSendRequest", [
        field("message", "string", "1..20000 characters.", true),
        field("userGesture", "boolean", "Sent from a trusted user click; resets loop budgets."),
      ]),
      examples: [{ body: { message: "Suggest three films" } }],
      response:
        "{sessionId:string,sendOutcome?:SendOutcome}. Success or error can carry unknown delivery; inspect the session before resending. No automatic replay. 429 delivery budget, 503 page recovery budget.",
      source: "v2/src/store-agent.ts",
    },
  ),
  operation(
    "list_store_agent_messages",
    "GET",
    "/stores/{store}/agent/messages",
    "Visible messages of the store's agent session plus its status.",
    {
      query: [
        field("from", "integer", "Conversation entry cursor."),
        field("limit", "integer 1..100", "Page size.", false, 50),
      ],
      examples: [{ query: { limit: "20" } }],
      response:
        "ConversationPage & {status:{state,sessionId}} | {sessionId:null,messages:[],status}",
      source: "v2/src/store-agent.ts",
    },
  ),
  operation(
    "get_store_agent_status",
    "GET",
    "/stores/{store}/agent/status",
    "Store agent status: none|working|idle|recovering|error|rate_limited.",
    { response: "{state:string,sessionId:string|null}", source: "v2/src/store-agent.ts" },
  ),
  operation(
    "invoke_store_action",
    "POST",
    "/stores/{store}/actions",
    "Record an _actions doc and deliver [spur-action v1] to the store's agent once per id.",
    {
      body: body("InvokeActionRequest", [
        field(
          "id",
          "string",
          "Action id ^[A-Za-z0-9_-]{8,64}$; repeats return the existing doc.",
          true,
        ),
        field("action", "string", "Action name ^[a-z0-9][a-z0-9_-]{0,63}$.", true),
        field(
          "label",
          "string",
          "1..80 chars, no control/quote/backslash/bracket/bidi; default action.",
        ),
        field(
          "source",
          '{kind:"page"}|{kind:"snippet",snippetId,instanceId,revision}',
          "Origin.",
          true,
        ),
        field("payload", "object", "JSON object, at most 49152 bytes.", true),
        field("userGesture", "boolean", "Sent from a trusted user click."),
        field("retryOf", "string", "Id of a failed action this retries."),
      ]),
      examples: [
        {
          body: {
            id: "act-00000001",
            action: "pick",
            source: { kind: "page" },
            payload: { film: "Dune" },
          },
        },
      ],
      response:
        "StoreDoc (status pending); 409 closed store, 429 pending cap or budget, 503 recovery budget.",
      source: "v2/src/store-actions.ts",
    },
  ),
  operation(
    "complete_store_action",
    "POST",
    "/stores/{store}/actions/{actionId}/complete",
    "Close a pending action as done or failed; expired or closed actions conflict.",
    {
      body: body("CompleteActionRequest", [
        field("status", '"done"|"failed"', "Outcome.", true),
        field("result", "unknown", "JSON result for done."),
        field("error", "string", "1..2000 chars for failed."),
      ]),
      examples: [{ body: { status: "done", result: { ok: true } } }],
      response: "StoreDoc",
      source: "v2/src/store-actions.ts",
    },
  ),
  operation("list_pages", "GET", "/pages", "List pages with identity, source and sync status.", {
    response: `{pages:PageSummary[]}. ${pageSummaryResponse}`,
    source: "v2/src/pages.ts",
  }),
  operation(
    "create_page",
    "POST",
    "/pages",
    "Create a Page and attempt its optional source import before responding.",
    {
      body: body("CreatePageRequest", [
        field("id", "string", "Page id ^[a-z0-9][a-z0-9-]{0,39}$.", true),
        field("title", "string", "1..120 printable characters; defaults to id."),
        field(
          "runtime",
          '"claude"|"codex"|"cursor"|"opencode"',
          "Page agent runtime.",
          false,
          "claude",
        ),
        field("model", "string", "Page agent model."),
        field("template", '"blank"', "Starter files.", false, "blank"),
        field(
          "source",
          "{path:string}",
          "Absolute daemon-host HTML/folder path without control characters. HTML publishes its parent folder, including siblings.",
        ),
      ]),
      examples: [{ body: { id: "films", title: "Films" } }],
      response: `${pageSummaryResponse} Initial source attempt completes before response; inaccessible source returns sync:error.`,
      status: 201,
      source: "v2/src/pages.ts",
    },
  ),
  operation(
    "update_page_source",
    "PATCH",
    "/pages/{pageId}/source",
    "Update a Page source binding; detach retains publication and native SQL.",
    {
      body: body("object", [
        field(
          "path",
          "string|null",
          "Absolute daemon-host HTML/folder path without control characters; null detaches and retains publication/SQL. HTML publishes its parent folder, including siblings.",
          true,
        ),
      ]),
      examples: [{ body: { path: "/path/to/site" } }, { body: { path: null } }],
      response: `${pageSummaryResponse} Initial source attempt completes before response; inaccessible source returns sync:error. Detach removes source/sync.`,
      source: "v2/src/pages.ts",
    },
  ),
  operation(
    "delete_page",
    "DELETE",
    "/pages/{pageId}",
    "Delete a page dir, its store and streams.",
    {
      response: "{deleted:true,id:string}",
      source: "v2/src/pages.ts",
    },
  ),
  operation(
    "get_page_file",
    "GET",
    "/pages/{pageId}/files/{path}",
    "Serve one page file; dot paths, data.sqlite*, page.yaml and _spur are hidden at every depth. Native SDK routes remain available.",
    {
      catchAllPathParams: ["path"],
      response: "Raw file, PAGE_CONTENT_TYPES MIME, cache-control no-store.",
      source: "v2/src/pages.ts",
    },
  ),
  operation(
    "stream_page_events",
    "GET",
    "/pages/{pageId}/events",
    "Page event stream (text/event-stream): change, reset, reload, agent.",
    {
      query: [field("since", "integer", "Replay changes after this seq; Last-Event-ID wins.")],
      examples: [{ query: { since: "0" } }],
      response: "text/event-stream; non-SSE Accept 406; 64 open streams 503.",
      source: "v2/src/pages.ts",
      extraResponses: [
        {
          status: 406,
          contentType: "application/json",
          description: "Accept lacks text/event-stream.",
        },
      ],
    },
  ),
];

/** Operations agents may list and dispatch through MCP. */
export const AGENT_OPERATIONS: readonly DaemonOperation[] = DAEMON_OPERATIONS.filter(
  (entry) => !entry.agentHidden,
);

export function getDaemonOperation(operationId: string): DaemonOperation | undefined {
  return AGENT_OPERATIONS.find((entry) => entry.operationId === operationId);
}

export type DaemonOperationSummary = Pick<
  DaemonOperation,
  "operationId" | "method" | "path" | "summary"
>;
interface OperationDescription<T> {
  operations: readonly T[];
  total: number;
  nextOffset?: number;
}
interface DescribeOptions {
  operationId?: string;
  offset?: number;
  limit?: number;
}
export function describeDaemonOperations(options: {
  operationId: string;
}): OperationDescription<DaemonOperation>;
export function describeDaemonOperations(options?: {
  offset?: number;
  limit?: number;
}): OperationDescription<DaemonOperationSummary>;
export function describeDaemonOperations(
  options: DescribeOptions,
): OperationDescription<DaemonOperation | DaemonOperationSummary>;
export function describeDaemonOperations(
  options: DescribeOptions = {},
): OperationDescription<DaemonOperation | DaemonOperationSummary> {
  if (options.operationId !== undefined) {
    const entry = getDaemonOperation(options.operationId);
    if (!entry) throw new Error(`Unknown daemon operation: ${options.operationId}`);
    return { operations: [entry], total: 1 };
  }
  const offset = options.offset ?? 0;
  const pageLimit = options.limit ?? 20;
  if (
    !Number.isInteger(offset) ||
    offset < 0 ||
    !Number.isInteger(pageLimit) ||
    pageLimit < 1 ||
    pageLimit > 50
  ) {
    throw new Error(
      "Operation offset must be a nonnegative integer and limit an integer from 1 to 50",
    );
  }
  const nextOffset = offset + pageLimit;
  return {
    operations: AGENT_OPERATIONS.slice(offset, nextOffset).map(
      ({ operationId, method, path, summary }) => ({ operationId, method, path, summary }),
    ),
    total: AGENT_OPERATIONS.length,
    ...(nextOffset < AGENT_OPERATIONS.length ? { nextOffset } : {}),
  };
}
