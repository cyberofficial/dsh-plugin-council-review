# Council Review — internal contracts (v1, frozen)

Every module in this plugin conforms to this file. The Lead owns this document; if a
change is needed, message the Lead with the exact proposed signature change and why.
Do not silently rename fields another module already consumes.

Package root: this repository (the directory containing `package.json`).
Target DSH: 0.2.2-rc.3, packages under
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
  maxRounds: 3,               // bounded round limit, 1..10
  concurrency: 3,             // max reviewer activations in flight, 1..maxSeats
  noProgressRounds: 1,        // stop after this many rounds without revision progress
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
  // Explicit child-route allowlist used only when the host exposes no session policy.
  // Empty array = only the inherited active route plus roleModels entries.
  extraAllowedRoutes: [],
}
```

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

## 3. `lib/engine/council.js` (pure, no ctx)

```js
export const REGULAR_WEIGHT = 1
export const SECURITY_WEIGHT_KEY = 2

// Seat brief areas; the lead may pick from these or supply its own focus string.
export const REVIEW_AREAS = [
  'correctness', 'security', 'compatibility', 'tests', 'maintenance',
  'performance', 'api-design', 'data-handling',
]

export function planCouncil({ size, minSeats, maxSeats, securityWeight, areas })
// size === 0/undefined -> size = clamp(default chosen by caller, min..max) evened to an odd number
// -> {
//   size, totalWeight,
//   seats: [
//     { id: 'seat-1', index: 1, role: 'correctness', area: 'correctness', weight: 1,
//       kind: 'regular', brief: '...' },
//     { id: 'seat-3', index: 3, role: 'security', area: 'security', weight: 2,
//       kind: 'security', brief: '...' },
//   ],
//   securitySeatId: 'seat-3',
// }
// `securitySeatRequired === false` seats resolvedSize regular seats (all weight 1)
// and omits securitySeatId; totalWeight === size, which is odd.
// Invariants: odd size, size >= minSeats, size <= maxSeats, exactly one security seat
// (unless disabled), weights: exactly one seat with weight === securityWeight when
// enabled, all others 1.
// Throws RangeError with code-ish message on invalid size.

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

export function renderTemplate(template, values)   // replaces {{name}}; throws on unknown placeholder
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
- Lead prompt: establish goal, scope, dependencies, exact revision; choose an odd reviewer
  count in [min,max]; never cast votes.

## 5. `lib/engine/report.js` (pure, no ctx)

```js
export function buildReport({ run })
// -> markdown string with sections in this order:
//   1. Status: approved | changes-requested | blocked | cancelled | no-progress | round-limit
//   2. Revision reviewed (id, mode, target)
//   3. Models used (per role, provider/model/effort; inherit marker)
//   4. Council roster (seat, area, weight, model)
//   5. Round-by-round votes (table: round, revision, approve weight/total, ratio, decision,
//      per-seat verdicts) — every round listed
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

With `background: true` (or `background.defaultMode: 'background'`), `execute()`
returns `{ runId, status: 'running', background: true, … }` as soon as the run is
registered. The run's lifetime is owned by a private AbortController in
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

Entry: `export const inject = ['tools', 'skills', 'subagents', 'llm', 'sessionProjections', 'connection']`

User-facing entry point: the **skill**. `apply()` registers four skills through
`ctx.skills.register`: `council-review` (model- and user-invocable) plus the
role protocols `council-review-seat`, `council-review-compiler` and
`council-review-worker` (model-invocable only). Each role protocol defines that
child's evidence rules and required `structured_output` reply, and every child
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
into a lead child turn. There is no slash command: DSH renders command rows only on history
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
    rounds: { type: 'integer', description: 'Round limit override for this run' },
    models: {
      type: 'object', additionalProperties: false,
      properties: {
        lead: routeSchema, reviewer: routeSchema, security: routeSchema,
        compiler: routeSchema, worker: routeSchema,
      },
    },
    authorized_paths: { type: 'array', items: { type: 'string' } },
    focus: { type: 'string' },
    run_id: { type: 'string', description: 'Continue/report an existing run (internal)' },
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
'caller', signal, cwd, prompt, parent: agent, agentOptions, outputSchema })` and keep
`activation.childId` as the seat session id. Every activation is disposed in a `finally`.
A parent model change during the run must NOT change the captured run models.

## 7. Plugin API routes (host → client)

Base: `/api/plugins/dsh-plugin-council-review` — the FULL pathname passed to
`ctx.connection.fetch.register({ path, ... })`; it must start with `/api/` and every route is an
EXACT path (no path parameters). Same-origin `connection.fetch` fence only (do not bypass).

Verified delta (docs/RESEARCH-HOST.md A5): `connection.fetch.register` paths are `Request` URLs
under the `/api` channel; nested ids travel as query/body, never as path segments.

```
GET  /config        -> { config,
                         defaults: { ...settingsDefaults, prompts: { <role>: shippedPromptText } },
                         catalog: [{provider, name, models:[{model,name,reasoningEfforts}]}],
                         allowedRoutes: [{provider, model}] | null, promptPlaceholders }
POST /config        body { config?: partial, reset?: boolean } -> { config, saved: true }
POST /cancel        body { runId } -> { cancelled: true, runId } | 400 | 404 (no active run)
GET  /runs          -> { runs: [{ runId, title, status, round, maxRounds, createdAt, updatedAt,
                                  sessionId, approved, mode, seats, totalWeight,
                                  approvedWeight, openable, cancelled }] }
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
  mode, round, maxRounds, revision: { id, label, kind, target, length },
  fallbacks: [{ at, round, role, seatId?, attempt, reason: 'error'|'timeout',
                stopReason?, code?, from: { provider, model }, to: { provider, model } }],
  fallbackBudget: { used, limit },
  fallbackRoutes: { lead: [...], reviewer: [...], security: [...], compiler: [...], worker: [...] } | undefined,
  fallback: { loop, timeLimitSeconds, maxSwitches, maxRunSwitches, delayMs, sticky } | { enabled: false },
  directory,
  plan: { councilSize, focus, goal, details, leadSession }, // details = complete lead plan text
  models: { lead: {…}, reviewer: {…}, security: {…}, compiler: {…}, worker: {…},
            inherited: boolean, perRoleOverrides: {...} },
  council: { size, totalWeight, threshold: 0.75,
             seats: [{ seatId, index, role, area, weight, kind, brief }] },
  seats: [{ seatId, index, role, area, weight, kind, status, model,
             sessions: [{ round, revisionId, childSessionId, parentSessionId, mode, startedAt,
                          endedAt, available, route?, stopReason? }] }],
  voteRounds: [{ round, revisionId, startedAt, endedAt, tally: <tallyVotes result>,
                 votes: [{ seatId, verdict, summary, findingsCount, stoppedAt }],
                 decision: 'approved'|'revise' }],
  compiler: { status, sessions: [...], outputPreview, findingCount, disagreements, unresolvedSecurity },
  worker: { status, sessions: [...], changeSummary, patch, stoppedAt },
  timeline: [{ seq, at, phase, message, round, seatId? }],
  report, startedAt, finishedAt, cancelledReason,
  background: boolean, completionDelivered: boolean,
}
```
Seat session addresses: `parentSessionId` is the calling session, `childSessionId` is the
activation's session id, `mode` is the SUBAGENT CHAT address mode for a session-backed spawn child:
**`'continuable'`** (NOT the provider name; `parseSubagentChatAddress` accepts only
`one-shot | continuable | unknown` — docs/RESEARCH-HOST.md A8).
The client opens these with the native subagent chat resource.

## 8. Run state invariants (host)

Fallback invariants: a switch is recorded only after its delay completed and the
next activation actually started; `fallbacks` order equals the order the attempts
were made; a run with `fallback.enabled: false` produces no fallback entries and
no extra activations.

- Votes are keyed by `(seatId, revisionId)`. A second vote for the same pair is a duplicate and
  is recorded as ignored, never counted. A vote for a previous revision is stale and ignored.
- A reviewer whose child activation failed/aborted still occupies its seat weight in
  `totalWeight`; its vote is `missing` and contributes 0 approval weight.
- Every vote is fresh and tied to the revision it reviewed (`voteRounds[].revisionId`).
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
label `Council Review`) plus `settings.section.icon`, rendering every field from §1: council
sizing/rounds/concurrency, security weight (fixed-shape with explanation), mode defaults,
role model pickers fed from `GET /config` catalog + allowedRoutes, full prompt editors with
shipped defaults, per-field Reset and Save/Reload, inline validation errors from the host.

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
