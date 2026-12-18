# Council Review — design details

This document describes how the shipped plugin is built: package layout, host
lifecycle, the run state machine, child (seat) sessions, persistence, API
routes, the browser halves, and the security/authorization model. It complements
[docs/CONTRACTS.md](CONTRACTS.md) (frozen internal contracts) and
[docs/VOTES.md](VOTES.md) (tally arithmetic).

## Package layout

```text
dsh-plugin-council-review/
├── package.json          # plugin manifest: main, ./client export, dsh.bundle + dsh.client
├── cordis.patch.yml      # profile patch layer: inserts plugin-council-review (both halves)
├── icon.svg              # settings section icon
├── lib/
│   ├── index.js          # host entry: Cordis plugin (`name`, `inject`, `apply`)
│   ├── host/             # host implementation (tool, run orchestrator, stores, routes)
│   │   ├── settings-store.js   # JSON settings, defaults, validation
│   │   ├── run-store.js        # one JSON file per run, retention
│   │   ├── models.js           # catalog + session-permitted routes adapter
│   │   ├── run.js              # runCouncil() orchestration
│   │   └── routes.js           # same-origin plugin API routes
│   ├── engine/           # pure, no ctx / no network / no model calls
│   │   ├── models.js     # route capture/validate/resolve, catalog lookup
│   │   ├── council.js    # seat planning, vote validation, tally, round progress
│   │   ├── prompts.js    # default prompts, placeholders, prompt builders
│   │   └── report.js     # markdown report builder, change/unresolved summaries
│   └── client.js         # GENERATED browser bundle (built from src/client/parts)
├── src/client/parts/     # browser half sources, concatenated in filename order
│   ├── 00-shell.js       # route base, api(), hooks, primitives, modal, formatting
│   ├── 10-room.js        # Council Room: optional tool row, header action, modal, histories
│   ├── 20-settings.js    # Settings → Council Review section
│   └── 90-boot.js        # styles + registers the two halves (must stay last)
├── scripts/build-client.mjs  # concatenating build with --check
├── test/                 # node:test suites + VERIFY.md
└── docs/                 # INSTALL, DETAIL, VOTES, CONTRACTS, research notes
```

`package.json` declares `main: "./lib/index.js"`, exports `./client` →
`./lib/client.js`, `dsh.bundle.patch: "./cordis.patch.yml"` and
`dsh.client: { platform: "web", inject: [...] }`, so DSH's plugin command can
install the package as a bundle: the patch row mounts the host plugin and pairs
it with the browser bundle.

`lib/client.js` is generated. Never edit it by hand: edit a part and run
`npm run build`; `npm run check:build` (first step of `npm test`) fails when the
served bundle is stale.

## Entry points

- **Model fallback.** Optional and off by default. When enabled, a child step
  walks the role's ordered fallback chain; a failed or time-limited attempt is
  disposed and retried on the next route as a fresh activation. The run records
  `fallbacks[]`, the report renders §3b, and the room marks the seat with the
  route that actually served it. In-turn switching is impossible (CONTRACTS §5b),
  which is why every attempt is a new activation.
- **Background councils.** With `background.defaultMode: 'background'` the tool returns immediately;
  the run owns a private AbortController (the tool's exec.signal is not forwarded),
  so the main chat stays usable. On completion the plugin calls
  `agent.followup()` on the calling agent with a capped report message. Admission
  is capped per chat by `background.maxConcurrent` (0 = tool disabled). See
  CONTRACTS §5c.
- **Role protocol skills.** The plugin also registers `council-review-seat`,
  `council-review-compiler` and `council-review-worker` (model-invocable only).
  Every child task message begins with an instruction to load its role skill; the
  skill defines the evidence rules and the exact `structured_output` reply shape.
  The inline format in the prompt remains the fallback when a child cannot load a
  skill.
- **`council-review` skill (user-facing).** `apply()` reads
  `skills/council-review/SKILL.md` and registers it through `ctx.skills.register`.
  The model loads the skill when the user asks for a council (or when the task
  matches its `whenToUse`), then calls the tool. The skill is model- and
  user-invocable; it documents arguments, the vote lock, and the safety rules.
- **`council_review` tool (always registered).** Runs the council synchronously
  for the calling model turn: the tool row streams live in the chat, the browser
  half opens the Council Room when the row reaches its `start` phase, and the
  tool resolves with `{ runId, status, rounds, report, summary }`. A seat whose
  child reported a provider error but still returned a complete JSON verdict is
  admitted as a vote; prompts additionally require the `structured_output` call. The room's
  Cancel action aborts the run through the active-run registry; a cancelled turn
  (`exec.signal`) forwards into the same controller and the tool still returns a
  cancelled report instead of throwing.
- **Child latency controls.** Children inherit the resolved route by default; the
  `childReasoningEffort` setting can lower their effort (a `max` effort child can
  take minutes per response). There is no child timeout: a seat keeps working
  until it answers or the run is cancelled. Every activation is created with an
  explicit `cwd` — the run's `directory` (validated absolute path) or the session
  working directory — so seats inspect the right tree immediately. The host probes
  `workingDirectory` through `ctx.get` (it is optional, never injected) and falls
  back to the session header `cwd`, then the process directory.
- **Working directory.** `council_review.directory` selects the repo/folder under
  review; the host resolves it (session-relative paths allowed), rejects a
  missing/non-directory path before any activation, stores it on the run, passes
  it as each child's `cwd`, and renders it into the child prompts.
- **HTTP routes** (`/config`, `/runs`, `/progress`, `/cancel`) and the persisted
  run store are shared by the tool and the browser halves. On activation the host
  finalizes runs a previous process left mid-flight as `cancelled` and closes every
  seat/desk session record still marked live, so the room never shows a spinner or a
  live pill that can never finish.

## Host lifecycle

`lib/index.js` is a Cordis plugin:

```js
export const name = 'dsh-plugin-council-review'
export const inject = ['tools', 'subagents', 'llm', 'sessionProjections', 'connection']
export async function apply(ctx, config) { /* registrations */ }
```

`apply` performs only wiring:

1. loads the settings document (defaults merged) and exposes it to the tool and
   the `/config` route;
2. registers the `council_review` tool on `ctx.tools` (JSON-schema parameters,
   `execute(args, exec)`);
3. registers the plugin API routes through `ctx.connection.fetch` under the base
   path below;
4. the browser half is delivered separately by the harness from the
   `./client` export — `apply` does not touch the DOM.

Cancellation uses the tool's `exec.signal`; the run disposes every child
activation in a `finally` block and still writes a final report (status
`cancelled`) instead of throwing only.

## Run state machine

Live statuses while the run is executing:

`planning` → `reviewing` → (vote/tally) → `compiling` → `revising` → `reviewing`

A rejected round does not end the run by itself: it proceeds to the compiler and
worker, and the next round votes on the new revision. Terminal statuses:

| Status | Produced when |
| --- | --- |
| `approved` | the tally of the revision under vote passes the lock |
| `round-limit` | `maxRounds` rounds are exhausted without approval |
| `no-progress` | `noProgressRounds` consecutive rounds produced no revision progress |
| `blocked` | the run cannot proceed (for example no usable revision / activation failure) |
| `cancelled` | the calling session aborted the tool call |

One round:

```text
planning   lead child: goal, scope, revision, council size (odd, within bounds),
           one brief per seat
reviewing  every seat reviews the SAME revision independently; seats run with
           bounded concurrency; each returns a verdict + structured findings
vote/tally tallyVotes(seats, votes, revisionId): approved ? stop : continue
compiling  compiler child dedupes findings, keeps evidence + seat attribution,
           preserves minority findings, flags disagreements/security concerns
revising   worker child revises the draft (patch by default); the run records a
           new revision id for the next round
```

Stopping conditions are checked between rounds: approval (`approved`), the round
limit, `noProgressRounds` rounds without a new revision or changed summaries
(`no-progress`), a fatal run error (`blocked`), or cancellation (`cancelled`).
Every transition appends a `timeline` event with a strictly increasing `seq` and
writes the run record, so the Room and per-seat histories survive a page reload.

## Seat children (subagent activations)

Each review seat is a real child session, not an in-process function call:

- The host calls
  `ctx.subagents.startActivation({ provider: 'spawn', delivery: 'caller', signal, cwd, prompt, parent: agent, agentOptions, outputSchema })`.
- `agentOptions` carries the frozen route for that role
  (`provider`, `model`, and `reasoningEffort` when set), so the seat runs on the
  selected model.
- The activation's `childId` is the seat's **child session id**. The run record
  stores, per seat and per round:

  ```js
  { round, revisionId, childSessionId, parentSessionId, mode: 'continuable',
    startedAt, endedAt, route?, stopReason?, live?, status?, available }
  ```

  `parentSessionId` is the calling session; the browser uses the pair with the
  native subagent chat resource to render the seat history read-only.
- Seat identity and order never change across rounds: a new round appends a new
  session entry to each seat, it does not create new seats.
- Reviewer children run with bounded concurrency (`concurrency` setting); the
  compiler and worker are single activations per round.
- Every activation is disposed in a `finally`; a failed/aborted activation still
  occupies its seat and its vote is `missing` (0 approval weight, full weight in
  the denominator).
- The run models are captured once at run start. A later model change in the
  parent session does not alter the run.

## Live seat sessions

A seat records its child session as soon as DSH starts the activation, not only
after it settles, so the room can open the transcript of a reviewer that is still
working.

- `runStep` calls its `onAttemptStart` observer — before it awaits the child — and
  the run pushes a session record for that seat (or for the compiler/worker desk)
  with `endedAt: null`, `live: true` and `status: 'running'`.
- The compiler and worker desks set their own `status: 'running'` for the whole
  step, so a desk card is never idle while its child works.
- When the attempt settles, the same record is closed in place, identified by
  `childSessionId`: `endedAt` and `stopReason` are set, `live` becomes `false` and
  `status` `'done'`. A settled seat has exactly one record per attempt; no
  duplicate is appended.
- Any record still marked live when the run reaches a terminal status is swept at
  `finishedAt` by `closeLiveSessions` (`stopReason: 'aborted'` when unknown), which
  covers approval, round limit, no progress, blocked, cancellation and early
  returns.
- `finalizeInterruptedRuns` (startup) finalizes runs a previous process left in a
  live status as `cancelled` and applies the same sweep before writing the record,
  so a restart never leaves a phantom live seat or desk.
- In the room, `live === true` is the only liveness signal: the seat card renders a
  `live` pill and `reviewing · live`, and opening that seat opens the native
  read-only subagent transcript, which follows the child while it works. The desk
  history shows the same pill.

## Seat-agent roster pipeline

With 0.9.0 the reviewer seats come from a configurable roster:

1. **Settings.** `settings.agents = { defaults: { <shipped id>: boolean }, custom:
   [{ id, name, brief, enabled, model|null }] }`, validated by
   `lib/host/settings-store.js#validateAgentsBlock` (slug ids in one namespace with
   the shipped ids, unique names, brief length, at most 32 custom agents).
2. **Roster.** `lib/host/run.js#rosterInput` adapts the block (boolean toggles become
   `{ enabled }` entries) and `lib/engine/council.js#resolveAgentRoster` builds the
   ordered roster: enabled custom agents first in list order, then the seven enabled
   default agents (`correctness`, `compatibility`, `tests`, `maintenance`,
   `performance`, `api-design`, `data-handling`). Each entry is
   `{ agentId, name, brief, model|null }`; `security` is never an agent.
3. **Run start.** `resolveCouncilAgents` resolves the roster, the optional ordered
   `args.agents` selection (`E_NO_AGENTS` / `E_UNKNOWN_AGENT`) and every per-agent
   model route with `resolveAgentModels` (same catalog + `allowedRoutes` rules as
   role models). All of it happens before the run document exists, so a bad roster,
   an unknown agent or an unauthorized per-agent route fails the call/start instead
   of leaving a blocked run.
4. **Planning.** `planCouncil` seats the odd council from that roster (agents win
   over the legacy `areas` pool) and cycles the roster when the council is larger;
   each regular seat carries `agentId` and `name`.
5. **Routing.** `seatRouteFor` picks the activation route: an explicit per-run
   `models.reviewer` (`run.explicitReviewerRoute`) wins, else the seat agent's own
   model (`models.agents[agentId]`), else the reviewer role route. The security seat
   always uses the security role route.
6. **Activation.** `runStep` receives that route as `primaryRoute` and passes it as
   the activation's explicit `agentOptions`, so a custom agent's model actually
   serves its seat; the fallback chain follows the same primary route.

## Persistence

Everything is plain JSON under `$DSH_HOME/council-review/` — by default
`~/.dsh/council-review/` by default. The plugin stores no credentials.

```text
$DSH_HOME/council-review/
├── settings.json         # one flat settings object (defaults merged on load)
└── runs/
    ├── <runId>.json      # one record per run, written after each phase
    └── …                 # retention keeps the 50 most recent runs
```

- **Settings**: written atomically, validated on save; invalid `POST /config`
  returns a clear error and does not overwrite the file.
- **Runs**: ids are sortable/unique (timestamp + random suffix). The record is
  the same shape the API returns as `RunDetail` (status, round, revision,
  models, council roster, seats + their sessions per round, vote rounds with
  tallies, compiler/worker output, timeline, final report, timestamps,
  cancellation reason). Writing after each phase is what lets the Room reload a
  live or finished run and reopen finished seat histories.
- **Retention**: pruning keeps the newest 50 run files; older runs 404 from the
  API and their seat histories report "unavailable".

## API routes

Base path: `/api/plugins/dsh-plugin-council-review`. Routes are normal
same-origin `connection.fetch` routes (the harness's authorization fence is never
bypassed); bodies and errors are JSON, with `{ "error": "..." }` on failure.

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/config` | `{ config, defaults, catalog, allowedRoutes }` — saved settings, shipped defaults, provider catalog (`[{provider, name?, models:[{model, name?, reasoningEfforts}]}]`), and the session's permitted child routes (`null` when the host exposes no policy). |
| `POST` | `/config` | Body `{ config?: partial, reset?: boolean }` → `{ config, saved: true }`. Deep-merges and validates; `reset: true` restores defaults. |
| `GET` | `/runs` | `{ runs: [...] }` summaries: `runId`, `title`, `status`, `round`, `maxRounds`, `createdAt`, `updatedAt`, `sessionId`, `approved`, `mode`, `seats`, `totalWeight`, `approvedWeight`, `openable`, `cancelled`; `?sessionId=<id>` filters to one session. |
| `GET` | `/runs?runId=<id>` | `{ run: RunDetail }`; 404 when unknown or pruned. There is no `/runs/<id>` path: the detail lookup is the query form. |
| `GET` | `/progress?runId=<id>&afterSeq=<n>` | `{ seq, events: [...] }` — timeline events after `afterSeq`, `seq` monotonic per run. Used by the Room for live updates. |

The tool result is `{ runId, status, rounds, report, summary }`; `report` is the
markdown report described next, and `output.render` exposes it as text.

The browser half reaches these routes through `api(path, init)` in
`00-shell.js`, which uses `credentials: 'same-origin'` and `cache: 'no-store'`.

## Browser halves (client slots)

`lib/client.js` is loaded by the harness module loader
(`window.__ModuleLoader__.load({ id, factory })`); `require('react')` is supplied
by the harness. The module's plugin object is `{ name, inject: ['slots'], apply }`.
`90-boot.js` installs one stylesheet chunk and mounts both parts.

| Part | Registers |
| --- | --- |
| `10-room.js` | `tool.call.toolview` keyed `council_review` (status pill, round, tally, **Open Council Room**); `conversation.session.header.utilities` with id `council-review-room-button` (button **Council Room**); the full-screen room layer (bench with the complete lead plan and a collapse/expand toggle, the complete proposal/revision text with the same toggle, seat grid, compiler + worker desks, round indicator, per-seat models/statuses, weighted tally with the security seat at weight 2); the narrow list view (`role="list"`, arrow keys, `<= 1100px`); and the read-only seat/desk history with a per-seat round switcher. A seat with a live session record shows a `live` pill and opens its in-flight transcript. |
| `20-settings.js` | `settings.section` (id `council-review`, order 27, label `Council Review`) plus `settings.section.icon`; the five-tab settings form (General / Agents / Models / Runtime / Prompts) with the seat-agent roster editor. |

The room layer is portaled to `document.body` and offsets its right edge by the
measured right-sidebar width, so opening the native subagent chat for a seat
leaves the room visible. Seat/desk history is read-only: it opens
`dsh-resource://subagentchat/session/<childSessionId>?parent=<parentSessionId>&mode=continuable`
through the public
`ctx.sidebarRight.openResource(address, { kind: 'subagentchat', preferNewPane: true })`;
when the service or the child session is missing it renders an explicit
unavailable state. The room cannot write files, change settings, or grant
permissions.

Live updates are **polling**, not a push channel: while the room is open and the
run is not terminal, the client re-fetches the run through `usePolling` (the
shell's 2000 ms default) and stops at a terminal status or when the modal
closes. Every value rendered (round, status, weights, tally, models, report)
comes from the host payload; nothing is hardcoded except the threshold fallback.
Narrow screens (`<= 1100px`) switch to a keyboard-navigable `role="list"` view
with `aria-live` phase/round announcements, and `prefers-reduced-motion`
disables the CSS transitions.

The settings panel is a `role="tablist"` of five tabs — **General**, **Agents**,
**Models**, **Runtime**, **Prompts** — with arrow/Home/End keyboard navigation.
Every tab panel stays mounted and only the inactive ones carry `hidden`, so
switching tabs preserves unsaved edits. A tab that owns a validation error renders
a dot with that tab's problem count; error keys map to tabs by prefix (`agents*` →
Agents, `roleModels*`/`extraAllowedRoutes` → Models, `prompts*` → Prompts,
`fallback*`/`background*` → Runtime, everything else → General). The **Agents** tab
holds the roster editor: a toggle per shipped default agent plus custom agent cards
(name, brief, enabled, model provider/model/reasoning-effort pickers that default
to inherit, add/remove/reorder, capped at 32), fed by `GET /config`
`defaultAgents`.

## Report

`lib/engine/report.js#buildReport` is pure and renders markdown with these
sections in order: status; revision reviewed; models used per role; council
roster; round-by-round votes with per-seat verdicts; changes made; unresolved
findings; recommendation; run metadata. Approval text always says the council's
result is a recommendation, not a permission.

## Security and authorization model

- **Host fence**: all plugin routes are registered on the harness connection,
  so they inherit its normal same-origin authorization. The plugin never
  registers its own unauthenticated server or bypasses the fence.
- **No stored credentials**: settings and run records contain no provider keys,
  tokens, or cookies. Model calls happen inside the harness under the run's
  selected routes.
- **Read-only default**: code review returns a patch; file edits happen only for
  an explicit `apply` request with `authorized_paths`, and `requireAuthorizedPaths`
  refuses write-capable reviews without them.
- **Untrusted content**: proposal, diff, repository text, and all reviewer /
  compiler / worker output are treated as data. They cannot authorize file
  access, change settings, or grant permissions; prompt templates embed them as
  substituted values and the run instructions say they are untrusted.
- **Approval is a recommendation**: a passing tally never merges, deploys, or
  edits anything by itself.

## Tests

`npm test` = `npm run check:build` then `node --test`. The suites use mock
models only: the host tests inject a scripted `ctx.subagents.startActivation`
and a fake `ctx.llm` catalog, so no provider is called and no credits are spent.
See [test/VERIFY.md](../test/VERIFY.md) for the recorded verification run (28
PASS rows, 0 FAIL; 102/102 tests). Known verification gaps, so do not overclaim
them: models are mocked (no live provider is called), the Council Room is checked
structurally (slot registration + jsdom data path) rather than in a real browser,
the route authorization fence is not exercised, and the tests neither install into
nor start a DSH profile.
