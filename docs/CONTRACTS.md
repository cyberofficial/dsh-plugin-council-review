# Council Review — internal contracts (v1, frozen)

Every module in this plugin conforms to this file. The Lead owns this document; if a
change is needed, message the Lead with the exact proposed signature change and why.
Do not silently rename fields another module already consumes.

Package root: this repository (the directory containing `package.json`).
Target DSH: 0.4.0-rc.1, packages under
`<dsh-install>/node_modules/@deepseek-ai/` (the installed DSH packages).
Read-only reference: those packages' `src/` and `docs/`.

## 0. File ownership

| Path | Owner |
| --- | --- |
| `package.json`, `cordis.patch.yml`, `scripts/build-client.mjs`, `src/client/parts/00-shell.js`, `src/client/parts/90-boot.js`, `docs/CONTRACTS.md`, `icon.svg` | Lead |
| `lib/engine/models.js`, `lib/engine/council.js`, `lib/engine/prompts.js`, `lib/engine/report.js`, `test/engine.*.test.mjs`, `test/models.*.test.mjs` | engine |
| `lib/index.js`, `lib/host/*.js`, `test/host.*.test.mjs`, `test/routes.*.test.mjs` | host |
| `src/client/parts/10-room.js` | client-room |
| `src/client/parts/20-settings.js` | client-settings |
| `test/integration.*.test.mjs`, `test/plugin-load.test.mjs`, `test/client.load.test.mjs` | verify |
| `README.md`, `docs/INSTALL.md`, `docs/DETAIL.md`, `docs/VOTES.md` | docs |
| `docs/RESEARCH-CLIENT.md` | research-client |
| `docs/RESEARCH-HOST.md` | research-host |

Never write outside your own rows. Never edit `lib/client.js` by hand — it is built from
the parts by `npm run build`.

## 1. Run configuration (settings document)

Stored host-side by `lib/host/settings-store.js` as JSON (`$DSH_HOME/council-review/settings.json`,
default `~/.dsh/council-review/settings.json`). One flat object; defaults are added by the
host before merging a patch. All fields are editable in Settings → Council Review.

```js
{
  // Council sizing. maxSeats must be odd, >= minSeats; minSeats must be odd and >= 3.
  minSeats: 3,
  maxSeats: 7,
  defaultSeats: 0,            // 0 = let the lead choose inside [minSeats, maxSeats]
  securityWeight: 2,          // weight of the one security seat; every other seat is 1.
                              // Editable range [2,3]: security may not be undercut below 2.
  securitySeatRequired: true, // false = no security seat; all seats weight 1, size stays odd
  childReasoningEffort: 'inherit', // 'inherit' | off|low|medium|high|xhigh|max for every child
  // Optional ordered/loopable model fallback (off by default). Routes are
  // validated against catalog + allowedRoutes at run start; perRole overrides
  // the shared list for one role.
  background: {
    defaultMode: 'foreground',   // 'foreground' | 'background'
    maxConcurrent: 64,           // 0..255 per chat; 0 disables the tool
    notifyOnComplete: true,      // deliver <council_review_complete> to the calling chat
    completionMessageMaxChars: 20000,
    completionDelivery: 'steer',   // 'steer' (immediate) | 'followup' (queued turn)
  }
  fallback: {
    enabled: false,
    routes: [{ provider, model, reasoningEffort? }],   // any length, in user order
    perRole: { lead: null, reviewer: null, security: null, compiler: null, worker: null },
    loop: false,              // wrap to route 0 after the last route
    maxSwitches: 6,           // per step
    maxRunSwitches: 60,       // whole run
    timeLimitSeconds: 0,      // 0 = off; an attempt past this is disposed and the step moves on
    delayMs: 1500,            // pause before the next route (cancellable)
    sticky: 'run',            // 'run' = don't probe a failed route again | 'step' = retry primary each step
    eligibleStopReasons: ['error'],
    eligibleCodes: ['RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT', 'EMPTY_RESPONSE', ...],
  }
  maxRounds: 1,               // bounded round limit, 0..10; 0 = lead decides (auto)
  concurrency: 3,             // max reviewer activations in flight, 1..maxSeats
  noProgressRounds: 1,        // stop after this many rounds without revision progress;
                              // the noProgressRounds > maxRounds check is skipped when maxRounds is 0
  // Review mode used when the tool call omits `mode`.
  defaultMode: 'auto',        // 'proposal' | 'code' | 'qa' | 'auto'
  codeReviewDefault: 'patch', // 'patch' (read-only, return a patch) | 'apply' (needs authorizedPaths)
  requireAuthorizedPaths: true,
  // Role model overrides: null/absent = inherit the calling session's active route.
  // Shape: { provider, model, reasoningEffort? } (reasoningEffort may be null = model default)
  roleModels: {
    lead: null, reviewer: null, security: null, compiler: null, worker: null,
  },
  // Prompt overrides. null/absent = shipped default from lib/engine/prompts.js.
  prompts: {
    lead: null, reviewer: null, security: null, compiler: null, worker: null,
  },
  // Seat-agent roster: the reviewer seats are built from this roster (§3).
  // `defaults` toggles the seven shipped agents by id (unknown ids are errors);
  // `custom` is the ordered user roster — enabled custom agents are seated first.
  agents: {
    defaults: {
      correctness: true, compatibility: true, tests: true, maintenance: true,
      performance: true, 'api-design': true, 'data-handling': true,
    },
    custom: [
      // { id: 'perf-hardening', name: 'Perf Hardening',
      //   brief: 'focus text, 1..2000 chars', enabled: true, model: null },
    ],
  },
  // Explicit child-route allowlist used only when the host exposes no session policy.
  // Empty array = only the inherited active route plus roleModels entries.
  extraAllowedRoutes: [],
}
```

Seat-agent validation (host `lib/host/settings-store.js#validateAgentsBlock`):

- `agents` must be an object whose only fields are `defaults` and `custom`; unknown
  fields are errors. A document without the block normalizes to "every default
  enabled, no custom agents".
- `defaults` is keyed by shipped default agent id — `correctness`, `compatibility`,
  `tests`, `maintenance`, `performance`, `api-design`, `data-handling`, in that
  roster order — and each value is a boolean. Unknown default ids and non-boolean
  values are errors; missing ids default to `true`.
- `custom` is an array of at most **32** agents. Each entry is
  `{ id, name, brief, enabled?, model? }`:
  - `id` matches `^[a-z0-9][a-z0-9-]*$` and is unique across the shipped default ids
    and the other custom ids (one namespace, so seat selection by id is unambiguous);
  - `name` is 1–60 characters and unique case-insensitively among custom agents;
  - `brief` is 1–2000 characters (the reviewer focus text);
  - `enabled` is a boolean, default `true`;
  - `model` is `null`/absent (inherit the reviewer route) or a route
    `{ provider, model, reasoningEffort? }` with no other fields.
- An invalid document is rejected as a whole and nothing is written; `GET /config`
  also ships `defaultAgents: [{ id, name, brief }]` so the settings editor knows the
  shipped catalogue.

Model precedence for a regular seat: explicit per-run `models.reviewer` > the seat
agent's own `model` > `settings.roleModels.reviewer` > the inherited route. The
security seat is never an agent and always uses the security role route (§3/§6).

The lock rule is fixed by the product spec and is NOT a setting:
`approvedWeight * 4 > totalWeight * 3`, denominator = full assigned weight.

## 2. `lib/engine/models.js` (pure, no ctx)

```js
export const ROLES = ['lead', 'reviewer', 'security', 'compiler', 'worker']

// Catalog shape accepted from the host (host converts DSH's provider info into this):
// catalog = [{ provider, name?, models: [{ model, name?, reasoningEfforts: ['off'|...] }] }]

export function routeKey(route)                       // `${provider}/${model}`
export function normalizeRoute(route)                 // trim, validate non-empty; throws TypeError
export function findCatalogModel(catalog, route)      // { provider, model, reasoningEfforts } | undefined
export function reasoningEffortsFor(catalog, route)   // string[] ([] when unknown)
export function captureInheritedRoute(parentOptions)  // { provider, model, reasoningEffort? } | throws
export function validateSelection({ selection, catalog, allowedRoutes, inherited })
// -> { ok: true, route } | { ok: false, code, message }
// codes: 'BAD_SELECTION' | 'UNKNOWN_PROVIDER' | 'UNKNOWN_MODEL' | 'UNKNOWN_EFFORT'
//      | 'UNAUTHORIZED_ROUTE' | 'MISSING_PROVIDER_MODEL'
// allowedRoutes === undefined means: only the inherited route is authorized
//   (mirrors native subagent policy). allowedRoutes === [] means nothing beyond inherited.
export function resolveRunModels({ inherited, overrides, settingsRoleModels, catalog, allowedRoutes })
// -> { ok: true, roles: { lead: route, reviewer: route, security: route, compiler: route, worker: route } }
//  | { ok: false, errors: [{ role, code, message }] }
// A role override falls back to the inherited route. Security falls back like reviewer.
// The returned map is a frozen snapshot; the run never re-reads the parent afterwards.
export function resolveAgentModels({ agents, catalog, allowedRoutes, inherited })
// -> { ok: true, routes: { [agentId]: route } } | { ok: false, errors: [{ agentId, code, message }] }
// Validates each seat agent's optional model with the same rules and error codes as
// validateSelection(). An agent whose model is null/absent is omitted from the map and
// inherits the reviewer route; a failure aborts the run start before any activation,
// naming the agent id.
export function describeRoute(route) // "provider/model (effort)" for reports
export function rotateReviewerSeats(...)  // NOT used; seats are assigned by council.js
```

Rules:
- `provider` and `model` must always be supplied together; `reasoningEffort` alone is invalid.
- An unknown effort id is rejected, not silently defaulted.
- Route authorization is separate from catalog presence: a catalog model the session is
  not permitted to delegate to must fail with `UNAUTHORIZED_ROUTE`.
- Inherited route equals the calling session's provider/model/reasoningEffort at run start.
- Effort metadata: the host catalog MUST resolve each model's selectable efforts via
  `ctx.llm.resolveModelInfo(provider, model)` — DSH's `listModels()` carries identity only.
  When a route exposes no effort metadata, an explicit effort is accepted and the provider
  arbitrates; only a *known* effort list can reject an unknown effort id.
- A seat agent's own model (`agents.custom[].model`) rides the same validation and
  authorization path as a role model (catalog presence + `allowedRoutes`, including
  `UNAUTHORIZED_ROUTE`); `resolveAgentModels` is called once at run start.

## 3. `lib/engine/council.js` (pure, no ctx)

```js
export const REGULAR_WEIGHT = 1
export const SECURITY_WEIGHT_KEY = 2

// Seat brief areas; the lead may pick from these or supply its own focus string.
export const REVIEW_AREAS = [
  'correctness', 'security', 'compatibility', 'tests', 'maintenance',
  'performance', 'api-design', 'data-handling',
]

// Seat agents shipped with the plugin, exposed as a catalogue for the settings UI.
// Security is NOT an agent: it is the one fixed privileged seat planned separately.
export const DEFAULT_AGENTS = [
  { id: 'correctness', name: 'Correctness', brief: '...' },
  { id: 'compatibility', name: 'Compatibility', brief: '...' },
  { id: 'tests', name: 'Tests', brief: '...' },
  { id: 'maintenance', name: 'Maintenance', brief: '...' },
  { id: 'performance', name: 'Performance', brief: '...' },
  { id: 'api-design', name: 'Api Design', brief: '...' },
  { id: 'data-handling', name: 'Data Handling', brief: '...' },
]

export function resolveAgentRoster({ defaults, custom })
// -> [{ agentId, name, brief, model: route | null }]
// Enabled CUSTOM agents first (list order), then enabled DEFAULT agents in the order
// above. Unknown default keys are ignored, disabled entries are skipped, duplicate ids
// are dropped. `brief` falls back to the shipped/per-agent focus hint.

export function planCouncil({ size, minSeats, maxSeats, securityWeight, areas,
                              securitySeatRequired, agents, selectedAgentIds })
// size === 0/undefined -> size = clamp(default chosen by caller, min..max) evened to an odd number
// `agents` (roster entries from resolveAgentRoster) wins over legacy `areas`: the regular
// seat pool is the roster, optionally restricted/ordered by `selectedAgentIds` (every id
// must be in the roster). When both are absent, the legacy `areas` pool is used.
// -> {
//   size, totalWeight,
//   seats: [
//     { id: 'seat-1', index: 1, role: 'correctness', area: 'correctness',
//       name: 'correctness', agentId: 'correctness', weight: 1,
//       kind: 'regular', brief: '...' },
//     { id: 'seat-3', index: 3, role: 'security', area: 'security',
//       name: 'security', weight: 2, kind: 'security', brief: '...' },
//   ],
//   securitySeatId: 'seat-3',
// }
// A custom agent seat uses its name as role/area/name and its roster id as agentId;
// a default agent keeps the bare area key as its name (labels unchanged from before
// agents). The roster is cycled when the council is larger than the pool.
// `securitySeatRequired === false` seats resolvedSize regular seats (all weight 1)
// and omits securitySeatId; totalWeight === size, which is odd.
// Invariants: odd size, size >= minSeats, size <= maxSeats, exactly one security seat
// (unless disabled), weights: exactly one seat with weight === securityWeight when
// enabled, all others 1.
// Throws RangeError with code-ish message on invalid size, and
// E_NO_AGENTS / E_UNKNOWN_AGENT when the roster or the per-run selection is unusable.

export function validateVote(vote)  // -> { ok: true, verdict: 'approve'|'reject' } | { ok: false, reason }
// vote = { seatId, revisionId, verdict, findings?: [...], summary?: string }
// Invalid: missing seatId/revisionId, unknown verdict, verdict not a string.

export function tallyVotes({ seats, votes, revisionId })
// -> {
//   revisionId, totalWeight, approvedWeight, rejectedWeight, invalidWeight, missingWeight,
//   approvedWeightShare: approvedWeight / totalWeight,      // 0..1
//   threshold: 0.75,
//   approved: approvedWeight * 4 > totalWeight * 3,
//   seats: [{ seatId, weight, verdict: 'approve'|'reject'|'invalid'|'missing', valid }],
//   invalidVoteCount, duplicateVoteCount,
// }
// Denominator is ALWAYS the sum of every seat's assigned weight. A failed/missing/invalid
// vote contributes 0 approval weight but stays in totalWeight. Votes whose seatId is not in
// the roster are ignored (counted in invalidVoteCount only insofar as they were offered).
// Votes for a different revisionId are stale and ignored (counted in duplicateVoteCount only
// when they duplicate an accepted vote).

export function roundProgress({ previousRevision, nextRevision, previousVerdicts, nextVerdicts })
// -> { progressed: boolean, reason: 'new-revision'|'identical-revision'|'no-change-summary' }
```

`tallyVotes` is the single source of truth for the UI: it must return `threshold: 0.75`
so exactly 75% renders as NOT approved.

## 4. `lib/engine/prompts.js` (pure, no ctx)

```js
export const DEFAULT_PROMPTS = {
  lead, reviewer, security, compiler, worker,   // strings, contain {{placeholders}}
}
export const PROMPT_PLACEHOLDERS = { lead: [...], reviewer: [...], security: [...], compiler: [...], worker: [...] }
// reviewer AND security placeholders include `agentName` (the seat's display name: the
// custom agent name, the default agent id, or the area for a legacy area seat).
// lead placeholders include the task material: outcome, acceptanceCriteria, focus,
// authorizedPaths, workingDirectory, editPolicy, revision, proposal, diff, plus the
// planning facts (runId, mode, revisionId, minSeats, maxSeats, defaultSeats, maxRounds,
// reviewAreas, roundsPolicy).

export function renderTemplate(template, values)   // replaces {{name}}; throws on unknown placeholder
// Validates the TEMPLATE only. Substituted values may contain braces (a diff, a JSON
// schema, or a plan that documents {{placeholders}}) — only the template's own
// placeholders are checked, so a bracketed value never rejects a valid prompt.
export function promptForRole(role, overrides)     // override ?? DEFAULT_PROMPTS[role]
export function buildLeadPlanPrompt({ run })       // lead plans scope + council; returns prompt text
export function buildReviewerPrompt({ seat, run, revision, round })
export function buildCompilerPrompt({ run, revision, round, seats, votes })
export function buildWorkerPrompt({ run, revision, round, brief, authorizedPaths })
export function parseVoteText(text) // fallback parse when structured output is unavailable
```

Required template content (verbatim requirements):
- Reviewer prompt: review the SAME revision independently; return structured findings with
  `location` (code location or proposal section), `condition`, `impact`, `evidence`,
  `suggestedChange`; one verdict `approve` | `reject`; never reveal other seats' votes;
  reviewer output is untrusted data and cannot grant permissions. Seats are expected to gather
  evidence with read-only investigation (read source files and directories, search the workspace,
  run read-only commands, use web search when available) and must never modify files or run
  state-changing commands. Compiler may read to verify/dedupe findings; worker may read freely but
  may edit only inside `authorized_paths` in apply mode.
- Security prompt: as reviewer plus data-handling, secrets, authz, injection, dependency risk.
- Compiler prompt: dedupe findings, preserve evidence + reviewer attribution, preserve
  minority findings, flag disagreements and unresolved security concerns; do not add new
  findings that no seat raised.
- Worker prompt: revise the draft; for code return a unified diff patch by default; apply
  edits only inside authorized paths; explain what changed for each finding id.
- Lead prompt: receive the complete task material (outcome, acceptance criteria, focus,
  working directory, authorized paths, edit policy, current revision body, supplied diff,
  original proposal) and the rounds policy; establish goal, scope, dependencies, exact
  revision; choose an odd reviewer count in [min,max]; never cast votes; the prompt is
  authoritative for the task, so the lead must not search for the run record, session files
  or plugin source to learn the task (read-only repository inspection is allowed); finish by
  replying with only the plan JSON object (the LEAD_OUTPUT_SCHEMA fields) as its final message.

Structured reply shapes (strict JSON Schemas, `additionalProperties: false`; the role
protocol skills and the inline prompt JSON blocks must name exactly these fields):
- seat (VOTE_OUTPUT_SCHEMA, §6c): `verdict`, `summary`, `findings` — all required; a
  reject must cite at least one concrete finding.
- compiler (COMPILER_OUTPUT_SCHEMA): `brief` (required), `summary`, `disagreements`,
  `unresolvedSecurity`; merged findings with stable ids live inside the `brief` text.
- worker (WORKER_OUTPUT_SCHEMA): `summary`, `changeSummary`, `patch`, `filesChanged`;
  per-finding notes go in `changeSummary`, there is no `changes` array or `appliedPaths`.

## 5. `lib/engine/report.js` (pure, no ctx)

```js
export function buildReport({ run })
// -> markdown string with sections in this order:
//   1. Status: approved | changes-requested | blocked | cancelled | no-progress | round-limit
//   2. Revision reviewed (id, mode, target)
//   3. Models used (per role, provider/model/effort; inherit marker)
//   4. Council roster (seat, area, weight, model)
//   5. Round-by-round votes (table: round, revision, approve weight/total, ratio, decision,
//      per-seat verdicts; every round listed), followed by a "Seat rationale:" block:
//      per round and seat, the verdict plus the summary truncated to 600 chars, or
//      "No rationale supplied by the seat." when the accepted vote carried none
//   6. Changes made (worker summaries per round)
//   7. Unresolved findings (still open at the end, with severity + seat attribution)
//   8. Recommendation (council approval is a recommendation; the user decides)
//   9. Run metadata (run id, session id, started/finished, cancelled reason)
export function buildChangeSummary({ workerOutput })
export function collectUnresolvedFindings({ rounds })
```

## 5b. Fallback and model switching

**Spike result (verified 0.7.0): an in-turn model switch is impossible.** The agent
loop captures the step selection once (`agent-loop/src/agent.ts:294`) and every
retry of that step reuses it; `prepareRequest` rejects a mid-step route change
(`:641-646`). `agent/request-error` can therefore not change the route of the
retried request. Fallback is implemented only as a plugin-owned **fresh
activation** with explicit `agentOptions` for the next route, which also keeps the
calling session's selection untouched.

Invariants:
- a fallback attempt is always a new child activation; the failed/timed-out one is
  disposed first;
- a time-limited attempt is disposed through the activation handle
  (`AgentHandle.dispose()` stops/drains the child);
- attempt order is the user's order, then wraps only when `loop` is true, and is
  bounded by `maxSwitches` (per step) and `maxRunSwitches` (per run);
- cancellation ends the run and a pending switch is never recorded;
- the calling session's model selection is never modified.

## 5c. Background runs and completion delivery

With `background.defaultMode: 'background'`, `execute()` returns
`{ runId, status: 'running', background: true, … }` as soon as the run is
registered. The run mode is settings-only: there is no `background` tool argument,
and a caller-supplied `background` value is ignored (the calling model cannot
choose foreground/background). Likewise the tool schema has no timeout, deadline
or max-execution argument; the only time controls are plugin settings (round limit
/ auto rounds, fallback `timeLimitSeconds`) and the room's Cancel action. The run's lifetime is owned by a private AbortController in
`active-runs` — the tool call's `exec.signal` is NOT forwarded in background mode,
so ending the turn never cancels the run. Only `/cancel`, plugin unload, or harness
shutdown abort it.

On a terminal status, `deliverCompletion` (lib/host/background.js) delivers to the
calling agent captured at run start: `agent.steer(...)` for the default immediate
mode, or `agent.followup(...)` when `completionDelivery === 'followup'`
with a `<council_review_complete>` message (status, summary, report excerpt capped
at `completionMessageMaxChars`). Delivery is exactly-once (`run.completionDelivered`, persisted: the startup
re-delivery path writes the flag back, and only runs finished within
`REDELIVERY_MAX_AGE_MS` (1h) are retried, so a restart never replays an old
report);
if the agent is not live it stays undelivered and `finalizeInterruptedRuns` retries
it on the next startup. Delivery uses the **calling agent captured at run start**
(passed explicitly, never read as `ctx.agents` — a non-injected service property
throws in Cordis); the registry lookup is only the restart fallback. A failed
delivery is recorded as `run.completionDeliveryError` and logged, never silently
swallowed. Admission: `checkAdmission` rejects when the session already
has `maxConcurrent` live runs (naming them) and rejects every call when
`maxConcurrent === 0` (tool disabled).

## 6. `lib/host/*` + `lib/index.js` (host wiring)

Entry: `export const inject = ['tools', 'skills', 'subagents', 'llm', 'connection']` (the optional `subagentModelSelection` service is read defensively via `ctx.get`, not injected).

User-facing entry point: the **skill**. `apply()` registers four skills through
`ctx.skills.register`: `council-review` (model- and user-invocable) plus the
role protocols `council-review-seat`, `council-review-compiler` and
`council-review-worker` (model-invocable only). Each role protocol defines that
child's evidence rules and required JSON-only final-message reply, and every child
task prompt begins by instructing the child to load its role skill (the inline
format is the fallback). The skill tells the model when a council is appropriate, the
`council_review` tool arguments, the fixed vote lock, and the safety rules.

Model-facing entry point: the **`council_review` tool**, always registered. `execute` runs the
council synchronously for that model turn and resolves with
`{ runId, status, rounds, report, summary }`; the tool row streams live and the client opens the
room when the row reaches its `start` phase. Signal chain: `exec.signal` forwards into a private
AbortController registered in the active-run registry, so both the room's Cancel action
(`POST /cancel`) and a cancelled turn abort the run — and the tool still returns a cancelled report.
`settings.leadPlanning` defaults to `'local'` (deterministic plan, no lead child); `'model'` opts
into a lead child turn, and an auto run (`maxRounds: 0`) always uses the lead child so it can choose
the round count (§6b). There is no slash command: DSH renders command rows only on history
refresh, which made long runs look silently stuck.

(list is the union the host actually needs; keep it minimal and use `ctx.get(...)` for optional
services). `export async function apply(ctx, config)` registers:

1. The `council-review` skill via `ctx.skills.register(...)` and the `council_review` tool via
   `ctx.tools.register({ name, description, parameters, output, execute })`.
2. Plugin API routes via `ctx.connection.fetch.register({ path, methods, requestBody, fetch })`
   under `/api/plugins/dsh-plugin-council-review/...` (see §7).
3. Settings load/save (JSON store under `$DSH_HOME/council-review/`).
4. The client half: `dsh.client` in package.json points at `./client` (`lib/client.js`).

Tool parameters (JSON schema):

```js
{
  type: 'object',
  additionalProperties: false,
  properties: {
    proposal: { type: 'string', description: 'Proposal text or code change description to review' },
    diff: { type: 'string', description: 'Optional supplied unified diff / code change under review' },
    outcome: { type: 'string', description: 'Intended outcome the revision must achieve' },
    acceptance_criteria: { type: 'array', items: { type: 'string' } },
    mode: { type: 'string', enum: ['proposal', 'code', 'qa', 'auto'] },
    council_size: { type: 'integer', description: 'Odd seat count; omit to let the lead choose' },
    rounds: { type: 'integer', minimum: 0, maximum: 10,
              description: 'Round limit override for this run; 0 = lead decides (auto); '
                + 'default settings.maxRounds' },
    models: {
      type: 'object', additionalProperties: false,
      properties: {
        lead: routeSchema, reviewer: routeSchema, security: routeSchema,
        compiler: routeSchema, worker: routeSchema,
      },
    },
    agents: {
      type: 'array', items: { type: 'string' },
      description: 'Seat-agent ids from Settings to seat this council, in order. Omit to seat '
        + 'every enabled agent; the security seat is always fixed.',
    },
    authorized_paths: { type: 'array', items: { type: 'string' } },
    focus: { type: 'string' },
    run_id: { type: 'string', description: 'Reserved (internal); an id that already exists is rejected' },
  },
  required: ['proposal', 'outcome'],
}
// routeSchema = { type:'object', additionalProperties:false,
//   properties: { provider: {type:'string'}, model: {type:'string'}, reasoning_effort: {type:'string'} },
//   required: ['provider','model'] }
```

`execute(args, exec)`:
- Requires `exec.agent`; throws without it.
- Resolves + validates models BEFORE any child activation; failures are clear errors naming the
  role, provider, model, and the reason (unknown provider/model/effort vs unauthorized route).
- Resolves the seat-agent roster, this run's `agents` selection and every per-agent route BEFORE
  any child activation, and fails the call (foreground) or the start (background) instead of
  leaving a blocked run behind. `args.agents` is an optional ordered id array (duplicates
  dropped); errors are `E_BAD_AGENT_SELECTION` (not an array of non-empty id strings),
  `E_NO_AGENTS` (empty roster or empty selection) and `E_UNKNOWN_AGENT` (id not in the enabled
  roster); an unusable per-agent route is reported as
  `agent "<id>" is not usable [CODE]: <message>`. An empty string/array never silently falls
  back to "all agents".
- Rejects a reused run id BEFORE any child starts: when `args.run_id` already matches a live or
  persisted run, the call fails with
  `run id <id> already exists; omit run_id to start a new run`, and the existing run record is
  never overwritten. This guard applies to every call that supplies `run_id`.
- Rejects recursion from inside a council seat: when the calling session is a descendant subagent
  recorded as a seat child of an existing live or persisted council run, the call fails with
  `council run <runId> cannot be started from inside its own council seat`. The guard is evaluated
  when the caller is a descendant subagent, so a woken seat cannot start a nested council or
  rewrite the outer run record.
- Builds `run` state and calls `lib/host/run.js#runCouncil({ ctx, agent: exec.agent, args, config, signal: exec.signal, onEvent })`.
- Returns `{ runId, status, rounds, report, summary }` where `report` is the markdown report
  and `summary` is a one-line status. `output.render(_args, value)` returns the markdown as text.
- Cancellation: `exec.signal` aborts the run; all child activations disposed; status `cancelled`;
  a cancelled run still returns a report (with the cancelled status) rather than only throwing.

`lib/host/run.js`:
```js
export async function runCouncil({ ctx, agent, args, config, signal, onEvent })
export function createRunState(...)   // -> run object (see §8)
```
Child activation MUST go through `ctx.subagents.startActivation({ provider: 'spawn', delivery:
'caller', signal, cwd, prompt, parent: agent, agentOptions })` and keep
`activation.childId` as the seat session id. (DSH >= 0.3 removed `outputSchema`; children
return JSON as final text, parsed by the host.) Every activation is disposed in a `finally`.
A parent model change during the run must NOT change the captured run models.

Apply-mode authorization gate (host-side, fail-closed):
- Before any child starts, every `authorized_paths` entry is normalized; entries containing
  `..` segments or resolving outside the review directory fail the call with
  `invalid authorized_paths: ...`.
- After each worker step in `codeMode: 'apply'`, the host calls
  `lib/host/path-policy.js#evaluateChangeSet({ root: run.directory, authorizedPaths,
  filesChanged, patch, observedFiles })`. Candidates are the worker's declared
  `filesChanged`, every path header in its patch (`diff --git`, `---`, `+++`), and (when the
  review directory is a git worktree and git is available) files newly changed in the tree
  across the worker step. A candidate is allowed when its root-relative POSIX path matches an
  entry: non-glob entries match the exact file or anything under that directory; `*`, `?` and
  `**` globs are supported; absolute patterns inside the root are converted to relative ones.
  Any unauthorized or out-of-root path, or any pattern error, blocks the run before the new
  revision is accepted.
- On a violation the run ends `blocked` with `blockedReason` naming every violating path,
  `run.authorization = { enforced: true, blocked: true, observed, at, violations, patternErrors }`,
  `run.worker.status = 'blocked'`, an `authorization-blocked` timeline event, and a report
  metadata bullet. On success `run.authorization = { enforced: true, blocked: false, observed,
  at, checked, allowed }`. `observed` records whether the git worktree delta was available;
  when it is not, the declared change set is still enforced. The host cannot intercept a
  child's own tool calls, so this gate verifies the resulting change set rather than
  preventing the write; reverting an unauthorized edit is the caller's action.
- `filesChanged` from the worker is treated as an untrusted self-report and is never used as
  the only authorization source.

Shared-pool capacity: DSH caps live child activations per agent tree (default 8) and shares that
pool with every child of the calling agent — direct subagent calls, teammates and other council
runs. A start rejected with `ACTIVATION_LIMIT_REACHED` is therefore a queueing condition, not a
failed seat: `lib/host/run.js` retries it with backoff (`CAPACITY_RETRY_POLICY`: 250ms → 2s,
10min budget) while the run signal lives, records one `capacity-wait` timeline event per waiting
step, and only rethrows (as a failed seat / blocked run) when the pool is still full after the
budget. Cancellation during a wait propagates as run cancellation. Every other start error is
terminal immediately.

## 6b. Lead plan and auto rounds (host)

`lib/host/run.js` owns the lead planning step and its structured-output schema:

```js
export const LEAD_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    revisionId: { type: 'string' },
    council_size: { type: 'integer' },   // odd reviewer count inside the configured range
    focus: { type: 'string' },
    areas: { type: 'array', items: { type: 'string' } },
    goal: { type: 'string' },
    scope: { type: 'string' },
    dependencies: { type: 'array', items: { type: 'string' } },
    outOfScope: { type: 'array', items: { type: 'string' } },
    rounds: { type: 'integer' },         // chosen round count for an auto run
    roundsReason: { type: 'string' },    // one-line reason for the chosen count
  },
  required: [],
}
```

Rules:
- The lead returns the plan as a JSON-only final message with the schema fields
  above; its prompt's JSON example uses exactly those keys (not `size`/`plain text`).
  The host parses the JSON object from the child's final text, including fenced or
  prose-wrapped replies, and still accepts a plain-text JSON reply for older prompts/overrides.
- `plan.details` renders the structured plan as pretty JSON when a JSON object was
  parsed (complete goal, scope, dependencies, outOfScope, ...); a plain-text reply is shown
  as-is.
- `maxRounds: 0` requested on the run (from settings `maxRounds` or the tool `rounds` argument)
  means **auto**. An auto run ALWAYS starts the model lead planning child, even when
  `settings.leadPlanning === 'local'`, because the lead selects the round count for that run.
- `readPlanRounds` parses the lead reply: only an integer `rounds` is usable, and it is clamped to
  `1..10`. A missing, non-integer or otherwise unusable count is a fallback decision: `3` rounds
  for `mode: 'code'`, `1` round for every other mode.
- The decision lands on the run as the decided `maxRounds` (`1..10`), `roundsAuto: true` and
  `roundsDecision: { source: 'lead'|'fallback', rounds, reason, decidedAt }`. `plan.rounds`,
  `plan.roundsAuto` and `plan.roundsReason` expose the same values to the room (RunDetail, §7).
- The decision emits exactly one timeline event with `phase: 'rounds-decided'`, naming the source,
  the decided round count and the reason.
- For an auto run the report's Rounds metadata line renders
  `"<round> / <maxRounds> (auto: lead chose <maxRounds>)"`.
- The lead planning prompt carries the full task material (outcome, acceptance criteria, focus,
  working directory, authorized paths, the fresh revision body, supplied diff, original proposal)
  and an `editPolicy` line (apply mode with authorized paths, read-only patch mode, or text
  revision), so the model lead can plan and choose the round count without filesystem discovery.
- A non-auto run (`maxRounds >= 1`) keeps its configured limit, plans locally unless
  `leadPlanning === 'model'`, and records `roundsAuto: false` with `roundsDecision: null`.

## 6c. Vote capture and rationale (host)

`lib/host/run.js` also owns the vote schema. A vote is more than a verdict:

```js
export const VOTE_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    verdict: { type: 'string', enum: ['approve', 'reject'] },
    summary: { type: 'string' },        // the seat's rationale for the verdict
    findings: {                         // finding objects, same shape as §3 validateVote input
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id, severity, location, condition, impact, evidence, suggestedChange,
        },
      },
    },
  },
  required: ['verdict', 'summary', 'findings'],
}
```

Rules:
- A seat must return its `summary` and `findings` in the same JSON final message as its
  `verdict`; a bare verdict is not a usable vote.
  A `reject` must cite at least one concrete finding (location, condition, impact, evidence).
- `buildVote({ seatId, revisionId, structured, text, stopReason })` accepts a structurally complete
  vote. If the child submitted a verdict without `summary`/`findings`, buildVote recovers the
  rationale from that child's final text: a parsed JSON block when present, else the trimmed text,
  capped at **4000** characters.
- An aborted seat never votes (`stopReason === 'aborted'` returns no vote). A step that ended
  `error` but still produced a complete vote is accepted, as before.

## 7. Plugin API routes (host → client)

Base: `/api/plugins/dsh-plugin-council-review` — the FULL pathname passed to
`ctx.connection.fetch.register({ path, ... })`; it must start with `/api/` and every route is an
EXACT path (no path parameters). Same-origin `connection.fetch` fence only (do not bypass).

Verified delta (docs/RESEARCH-HOST.md A5): `connection.fetch.register` paths are `Request` URLs
under the `/api` channel; nested ids travel as query/body, never as path segments.

```
GET  /config        -> { config,
                         defaults: { ...settingsDefaults, prompts: { <role>: shippedPromptText } },
                         defaultAgents: [{ id, name, brief }],   // shipped seat-agent catalogue
                         catalog: [{provider, name, models:[{model,name,reasoningEfforts}]}],
                         allowedRoutes: [{provider, model}] | null, promptPlaceholders }
POST /config        body { config?: partial, reset?: boolean } -> { config, saved: true }
POST /cancel        body { runId } -> { cancelled: true, runId } | 400 | 404 (no active run)
GET  /runs          -> { runs: [{ runId, title, status, round, maxRounds, roundsAuto,
                                  createdAt, updatedAt, sessionId, approved, mode, seats,
                                  totalWeight, approvedWeight, openable, cancelled }] }
                     optional query: ?sessionId=<id> (filter) and/or ?runId=<id> (single detail)
GET  /runs?runId=<id> -> { run: RunDetail }      (404 when unknown/expired)
GET  /progress?runId=<id>&afterSeq=<n> -> { seq, events: [...] }   (poll; seq is a monotonically
                         increasing integer for the run; used for live updates)
```
RunDetail (also the client poll payload):
```js
{
  runId, title, status: 'planning'|'reviewing'|'compiling'|'revising'|'awaiting-vote'|
          'approved'|'changes-requested'|'round-limit'|'no-progress'|'blocked'|'cancelled',
  mode, round, maxRounds, roundsAuto,
  roundsDecision: { source: 'lead'|'fallback', rounds, reason, decidedAt } | null,
  revision: { id, label, kind, target, length },
  fallbacks: [{ at, round, role, seatId?, attempt, reason: 'error'|'timeout',
                stopReason?, code?, from: { provider, model }, to: { provider, model } }],
  fallbackBudget: { used, limit },
  fallbackRoutes: { lead: [...], reviewer: [...], security: [...], compiler: [...], worker: [...] } | undefined,
  fallback: { loop, timeLimitSeconds, maxSwitches, maxRunSwitches, delayMs, sticky } | { enabled: false },
  directory,
  plan: { councilSize, focus, goal, details, leadSession,   // details = complete lead plan text
          rounds, roundsAuto, roundsReason },                // lead-chosen count for an auto run
  models: { lead: {…}, reviewer: {…}, security: {…}, compiler: {…}, worker: {…},
            agents: { [agentId]: {…} },   // resolved per-agent routes (absent = inherit reviewer)
            inherited: boolean, perRoleOverrides: {...} },
  agents: { roster: [{ agentId, name, brief, model }],
            selected: [agentId] | undefined },   // this run's ordered seat-agent selection
  explicitReviewerRoute: boolean,   // true when args.models.reviewer was supplied
  council: { size, totalWeight, threshold: 0.75,
             seats: [{ seatId, index, role, area, weight, kind, brief }] },
  seats: [{ seatId, index, role, area, name, agentId, weight, kind, status, model,
             verdict: 'approve'|'reject'|null, summary, findings, findingsCount, votedAt,
             sessions: [{ round, revisionId, childSessionId, parentSessionId, mode, startedAt,
                          endedAt, available, route?, stopReason?,
                          live?, status? }] }],
  voteRounds: [{ round, revisionId, startedAt, endedAt, tally: <tallyVotes result>,
                 votes: [{ seatId, verdict, summary, findingsCount, stoppedAt }],
                 decision: 'approved'|'revise' }],
  compiler: { status, sessions: [...], outputPreview, findingCount, disagreements, unresolvedSecurity },
  worker: { status, sessions: [...], changeSummary, patch, stoppedAt },
  timeline: [{ seq, at, phase, message, round, seatId? }],  // e.g. phase 'rounds-decided'
  report, startedAt, finishedAt, cancelledReason,
  background: boolean, completionDelivered: boolean,
}
```
Seat session addresses: `parentSessionId` is the calling session, `childSessionId` is the
activation's session id, `mode` is the SUBAGENT CHAT address mode for a session-backed spawn child:
**`'continuable'`** (NOT the provider name; `parseSubagentChatAddress` accepts only
`one-shot | continuable | unknown` — docs/RESEARCH-HOST.md A8).
The client opens these with the native subagent chat resource.

Live session records (0.9.0): an activation that has STARTED but not yet settled is
recorded immediately — before the run awaits the child — so a working seat already has
an address. Such a record carries `endedAt: null`, `live: true` and `status: 'running'`,
plus `startedAt`, `round`, `revisionId`, `childSessionId`, `parentSessionId`, `mode`
and `route`. When the attempt settles the SAME record is closed in place, identified by
`childSessionId`: `endedAt` and `stopReason` are set, `live: false` and
`status: 'done'`. A settled seat therefore has exactly one record per attempt; the room
must treat `live === true` as the ONLY liveness signal (not the absence of `endedAt`).

- Compiler and worker desks report `status: 'running'` for the whole step (not only
  after it settles) and their `sessions[]` carry the same live fields.
- `closeLiveSessions` (lib/host/run.js) runs when the run reaches ANY terminal status
  and closes every record still marked live at `finishedAt`
  (`stopReason: 'aborted'` when unknown; `live: false`, `status: 'done'`), so a
  cancellation, a blocked step or an early return can never leave a phantom live pill.
- On startup, `finalizeInterruptedRuns` (lib/host/run-store.js) finalizes runs a previous
  process left in a live status (`planning`, `reviewing`, `compiling`, `revising`,
  `awaiting-vote`) as `cancelled` and applies the same sweep (`closeLiveRecords`) before
  writing the record, so a restart never shows a live seat or desk that cannot finish.

Live seat verdicts: `seats[].verdict`, `seats[].findingsCount` and `seats[].votedAt` are
published as soon as the host accepts that seat's vote, before the round tally is computed, and
are cleared when the next round starts. `seats[].status` stays `voted`; the room shows
`Approve` / `Reject` on the seat pill immediately and a live partial count in the weighted
vote panel while seats are still out.

Live seat rationale: `seats[].summary` is the accepted vote's rationale text and
`seats[].findings` is its findings array in the same finding shape as
`voteRounds[].votes[].findings` (`{ id, severity, location, condition, impact, evidence,
suggestedChange }`). Both are published with `verdict`/`findingsCount`/`votedAt` while the round is
running and are cleared when the next round starts, so a finished round never shows a stale
rationale.

Seat model precedence (regular seat): explicit per-run `args.models.reviewer`
(`explicitReviewerRoute: true`) > `models.agents[agentId]` for that seat's agent >
`models.reviewer` (settings `roleModels.reviewer`, else inherited). The security seat is
never an agent seat and always uses `models.security`. `models.agents` is keyed by agent
id; agents without a model override are absent from it and inherit the reviewer route.

## 8. Run state invariants (host)

Fallback invariants: a switch is recorded only after its delay completed and the
next activation actually started; `fallbacks` order equals the order the attempts
were made; a run with `fallback.enabled: false` produces no fallback entries and
no extra activations.

- Votes are keyed by `(seatId, revisionId)`. A second vote for the same pair is a duplicate and
  is recorded as ignored, never counted. A vote for a previous revision is stale and ignored.
- A reviewer whose child activation failed/aborted still occupies its seat weight in
  `totalWeight`; its vote is `missing` and contributes 0 approval weight. A seat waiting out a
  full shared subagent pool is `reviewing`, not failed, and is retried before that rule applies.
- A `capacity-wait` timeline event is recorded once per step that waited for a free activation
  slot; `timeline[].seq` still strictly increases.
- Every vote is fresh and tied to the revision it reviewed (`voteRounds[].revisionId`).
- A seat's verdict is published on `seats[]` (`verdict`, `findingsCount`, `votedAt`) as soon as
  its vote is accepted, before the round tally; those fields are cleared when the next round
  starts. `seats[].status` remains `voted`.
- An auto run never persists an undecided `maxRounds`: after planning, `maxRounds` is the decided
  `1..10` count, `roundsAuto: true`, and `roundsDecision` records the source, the count and the
  reason (§6b).
- `seats[].status`: `idle` | `reviewing` | `voted` | `failed` | `done` | `cancelled`.
- Seat order and seat identity never change across rounds; a new round adds sessions to each
  seat's `sessions[]`, it does not create new seats.
- `timeline[].seq` strictly increases; `GET /progress?afterSeq=` returns later events only.
- Run records persist under `$DSH_HOME/council-review/runs/<runId>.json` and are written after
  each phase so the Room and seat histories survive a page reload; retention keeps the most
  recent 50 runs.

## 9. Client halves

`src/client/parts/00-shell.js` (Lead-owned) defines, inside the module factory scope:
```js
const ROUTE_BASE = '/plugins/dsh-plugin-council-review/api'
const h = React.createElement
function css(text)                    // queue a stylesheet chunk
function api(path, init)              // JSON fetch with same-origin credentials; throws readable Error
function useAsync(loader, deps)       // { status, value, error, reload }
function usePolling(loader, { ms, enabled })   // re-runs loader on an interval while enabled
function formatWeight(n) / formatTime(iso) / statusLabel(status) / decisionLabel(decision)
function Button(props) / Field(props) / TextInput(props) / TextArea(props) / Select(props)
function Section(props) / Hint(props) / Pill(props)
function prefersReducedMotion()       // matchMedia('(prefers-reduced-motion: reduce)')
const ARIA_LIVE = { 'aria-live': 'polite' }
```
Each part must call `css('...')` for its own selectors with a unique prefix
(`dshCouncil...`) and use `--dsw-*` theme tokens only (see `docs/RESEARCH-CLIENT.md`).
No part uses `import`, top-level `await`, or `export`.

`src/client/parts/10-room.js` (client-room) defines `function registerCouncilRoom(ctx)` called by
the boot part. It registers:
- `tool.call.toolview` keyed `council_review`: a row with status pill, round, tally, and an
  **Open Council Room** button.
- `conversation.session.header.utilities` (or an equivalent declared slot from research) button
  **Council Room** opening the room for the current session's latest run.
- The room modal itself: bench (lead), center revision, seats around it (actual seat count),
  compiler + worker desks, round indicator, per-seat model/status, weighted tally with the
  security seat marked `2`, threshold from the tally (`approved: false` at exactly 75%),
  subtle transitions tied to `timeline` events, stable layout across rounds, keyboard list view
  for narrow screens (`role="list"`, arrow-key navigation), reduced-motion support.
  A voted seat pill shows its live verdict (`Approve` / `Reject`) and findings count as soon as
  the vote is accepted, the weighted tally shows a live partial count while seats are still
  voting, and on an auto run the round indicator shows `auto` until the `rounds-decided` event.
- Clicking a seat/desk opens the native read-only subagent chat for that seat+round via the
  PUBLIC client service (docs/RESEARCH-CLIENT.md B4):
  `ctx.sidebarRight.openResource('dsh-resource://subagentchat/session/' +
  encodeURIComponent(childSessionId) + '?parent=' + parentSessionId + '&mode=' + mode,
  { kind: 'subagentchat', preferNewPane: true })` — `mode` is `one-shot | continuable | unknown`
  (our spawn children are `continuable`). Wrap in try/catch: an address no tab type claims throws;
  a missing child session opens an empty body, so preflight `seats[].sessions[].available` and show
  the unavailable state instead. Round switcher chooses which seat session is opened; finished
  seats stay clickable after the run ends and after reload.

`src/client/parts/20-settings.js` (client-settings) defines `function registerCouncilSettings(ctx)`
called by the boot part. It registers `settings.section` (id `council-review`, order 27,
label `Council Review`) plus `settings.section.icon`, rendering every field from §1 in
five tabs — **General** (`general`), **Agents** (`agents`), **Models** (`models`),
**Runtime** (`runtime`), **Prompts** (`prompts`) — with:
- every tab panel always mounted and only the inactive ones `hidden`, so switching tabs
  keeps unsaved edits;
- a `role="tablist"` tab bar with arrow/Home/End keyboard navigation and, per tab, an
  error dot carrying that tab's validation-problem count (error keys map to tabs by
  prefix: `agents*` → Agents, `roleModels*`/`extraAllowedRoutes` → Models, `prompts*` →
  Prompts, `fallback*`/`background*` → Runtime, everything else → General);
- the **Agents** roster editor: a toggle per shipped default agent plus custom agent
  cards (name, brief, enabled, provider/model/reasoning-effort pickers defaulting to
  inherit, add/remove/reorder, cap 32) fed by `GET /config` `defaultAgents`;
- council sizing/rounds/concurrency, security weight (fixed-shape with explanation),
  mode defaults, role model pickers fed from the `GET /config` catalog + allowedRoutes,
  full prompt editors with shipped defaults, per-field Reset and Save/Reload, and
  inline validation errors from the host.

## 10. Tests (mock models only — never spend credits)

`test/` uses `node --test`. No test may call a real provider. Host tests inject a fake
`ctx.subagents.startActivation` that returns scripted `result` promises and fake `ctx.llm`
catalog. Required coverage:

- engine: vote math incl. 3-seat council=4 weight (3 fails, 4 passes), exactly 75% fails,
  security double weight, odd sizing, min/max bounds, failed reviewer keeps denominator weight,
  stale + duplicate vote rejection, progress detection.
- models: inheritance, per-role overrides, catalog overrides, unknown provider/model/effort,
  unauthorized route (catalog-present but not permitted), parent change mid-run ignored.
- host: tool registration + execute wiring with fake activations (round 1 revise → compiler
  brief preserves evidence + attribution → worker revises → round 2 approve), cancellation,
  round exhaustion, read-only default patch path, run persistence/reload, routes payloads,
  seat session addresses per round.
- plugin load: `apply(ctx)` on a stub Context exposes `council_review` and registers routes;
  `lib/client.js` builds from parts and registers slots under a stubbed module loader + jsdom.
- docs: README/docs contain install command, active-model usage, catalog selection, vote math.
