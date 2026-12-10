# RESEARCH-HOST — DSH 0.2.2-rc.3 host APIs for Council Review

Verified against installed packages (read-only):
`<dsh-install>/node_modules/@deepseek-ai/` (version `0.2.2-rc.3`).
Evidence form: `package/src/file.ts:LINE`. `UNVERIFIED` marks anything not observable in source.
**Constraint found while verifying:** no local plugin imports `@deepseek-ai/*` (grep over
the author's other DSH plugins `*/lib/*.js` -> 0 hits) and there is no `node_modules` under
the author's read-only reference workspace or `~/.dsh`; plugin code must stay dependency-free and **inline**
the small helper logic it needs (route inheritance, policy fold, home resolution).

---

## A1 — Tool registration

Contract: `dsh-tools/src/index.ts:128` `register(definition, options): () => void`.
`ToolDefinition` = `ToolSchema` (`name`, `description`, `parameters` raw JSON Schema
`Record<string, unknown>`) **plus mandatory** `output { schema, render(args, value), presentationMeta? }`
(`dsh-tools/src/contracts.ts:36-43`, `23`, `dsh-llm/src/types.ts:517-528`). Register throws when
`output.schema/render` is missing (`dsh-tools/src/index.ts:132-136`).
`execute(args, exec)`; `exec` is `ToolRunContext extends ToolExecution`:
`callId`, `rootCallId`, `name`, `arguments`, `agent?`, `toolSet?`, `parent?`, `token`,
`readonly signal: AbortSignal` (`contracts.ts:202`), `deferContext(msg)`, `concludeTurn()` (`contracts.ts:245`).
Raw registrations are **not** argument-validated by the executor: validate yourself
(local pattern `dsh-plugin-chrome-controller/lib/index.js:940-943,1271-1280`).
Client view later: slot `tool.call.toolview` (keyed, session scope) in
`dsh-client-ui-tool/src/client/contract/slots.ts:23-27`; its owner props carry the dispatched
call material per stage — `phase:'start'` block (args) and `phase:'result'` block (content/meta)
(`slots.ts:55-90`). `output.presentationMeta(args,value)` is persisted as `ToolResult.meta` on
`tool/result` (`contracts.ts:153`, `:23`), which is what the custom view reads without re-parsing text.

```js
export function registerCouncilTool(ctx, run) {
  return ctx.tools.register({
    name: 'council_review',
    description: 'Convene a weighted review council on one revision.',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: { proposal: { type: 'string' }, outcome: { type: 'string' } },
      required: ['proposal', 'outcome'],
    },
    output: {
      schema: { type: 'object', additionalProperties: false,
        properties: { runId: { type: 'string' }, status: { type: 'string' }, report: { type: 'string' } },
        required: ['runId', 'status', 'report'] },
      render: (_args, value) => [{ type: 'text', text: value.report }],
      presentationMeta: (_args, value) => ({ runId: value.runId, status: value.status }),
    },
    async execute(args, exec) {
      if (exec.agent === undefined) throw new Error('council_review requires a calling agent')
      exec.signal.throwIfAborted()
      if (typeof args.proposal !== 'string' || typeof args.outcome !== 'string') throw new Error('proposal and outcome are required')
      return run({ args, agent: exec.agent, signal: exec.signal })
    },
  })
}
```
USE: `ctx.tools.register({ name, description, parameters, output: { schema, render, presentationMeta }, async execute(args, exec) })`; read `exec.agent`/`exec.signal`; keep the disposer and release it on unload.

## A2 — Model catalog, inherited route, child-route policy

- `ctx.llm.listProviders(): LlmProviderInfo[]` -> `{ id, name }` (`dsh-llm/src/index.ts:498`,
  `dsh-llm/src/types.ts:230-235`).
- `await ctx.llm.listModels(provider): LlmModelInfo[]` -> `{ provider, id, name, description?, inputModalities?, badge? }`
  (`dsh-llm/src/index.ts:733`, `types.ts:369-385`) — **no reasoning efforts here**.
- `await ctx.llm.resolveModelInfo(provider, model, signal?)`: `LlmResolvedModelInfo` extends
  `LlmModelInfo` with `reasoning?: { efforts: [{ id, name, description? }], defaultEffort? }`
  (`dsh-llm/src/index.ts:775`, `types.ts:414-432,454-465`).
- Calling session's active route at run start = `parent.session.requestHeader()?.config`
  (`{provider, model, reasoningEffort?}`), falling back to `parent.options`
  (`dsh-subagent/src/child-agent.ts:68-88`, public export `index.ts:119`). `requestHeader()` is
  undefined before the first model request — always fall back to `agent.options`.
- Authorized child routes: durable event `'subagent/model-selection-policy'`
  `{ allowedModels: [{provider,model}] }` (`dsh-tool-subagent/src/model-selection-state.ts:17-25`),
  read only through the session projection key `subagentModelSelectionPolicy`
  (`stateOf(session)` -> `AllowedModelRoute[] | null`; `subagentModelSelectionPolicy()` returns
  `undefined` = "only the parent route", `model-selection-state.ts:44-60`). Projection register:
  `ctx.sessionProjections.register(def): Promise<ProjectionHandle>` (`dsh-session-projection/src/index.ts:322-336`);
  a duplicate key is shared when `stateVersion` and `wire.summary` match (`index.ts:404-419`);
  `ProjectionHandle.stateOf(session)` at `index.ts:51-60`. Erased runtime only calls
  `stateSchema.parse` on checkpoint rows (`index.ts:216,676`), so a `{ parse: v => v }` stub is
  runtime-safe here (TS type says ZodType; type-unsafe by design — ASSUMED acceptable: verified
  call sites only use `.parse`).
- Native authorization semantics to mirror: explicit selection needs provider+model together;
  allowed = policy list, or exactly the parent route when policy is absent; effort is validated by
  the adapter via `llm.resolveCallConfig(...)` (`dsh-tool-subagent/src/model-selection.ts:120-158,168-193`).

```js
async function validateRoute(llm, route, { allowedRoutes, inherited }) {
  if (typeof route?.provider !== 'string' || !route.provider || typeof route.model !== 'string' || !route.model) return { ok: false, code: 'MISSING_PROVIDER_MODEL' }
  if (!llm.listProviders().some(p => p.id === route.provider)) return { ok: false, code: 'UNKNOWN_PROVIDER' }
  let info
  try { info = await llm.resolveModelInfo(route.provider, route.model) } catch { return { ok: false, code: 'UNKNOWN_MODEL' } }
  const efforts = (info.reasoning?.efforts ?? []).map(e => e.id)
  // native treats a typed effort that is empty as invalid; absent/undefined = model default
  if (typeof route.reasoningEffort === 'string' && route.reasoningEffort !== '' && !efforts.includes(route.reasoningEffort)) return { ok: false, code: 'UNKNOWN_EFFORT' }
  const allowed = allowedRoutes === null || allowedRoutes === undefined
    ? route.provider === inherited.provider && route.model === inherited.model
    : allowedRoutes.some(r => r.provider === route.provider && r.model === route.model)
  return allowed ? { ok: true, route: { provider: route.provider, model: route.model, ...(route.reasoningEffort ? { reasoningEffort: route.reasoningEffort } : {}) } } : { ok: false, code: 'UNAUTHORIZED_ROUTE' }
}
```
USE: `ctx.llm.listProviders()` + `await ctx.llm.listModels(p)` + `await ctx.llm.resolveModelInfo(p, m)`; inherited = `agent.session.requestHeader()?.config ?? agent.options`; allowedRoutes = a host-only projection registered on key `subagentModelSelectionPolicy` (null/undefined => parent route only).

## A3 — Subagent activation

`ctx.subagents.startActivation(spec): Promise<SubagentActivation>` (`dsh-subagent/src/index.ts:259,267`).
Spec extends `SubagentStartRequest` (`types.ts:29-46,144-191`): `provider`, `label`, `name?`,
`childId?`, `signal` (required), `delivery: 'parent' | 'caller'`, plus `parent`, `prompt:
ContentBlock[]`, `cwd?`, `agentOptions?: {provider?, model?, reasoningEffort?, maxTokens?}`,
`agentPreset?`, `outputSchema?` (object-rooted schema in the enforced subset),
`maxDepth?`.
Provider `'spawn'` = `dsh-subagent-spawn-in-process` (default name `spawn`, config `providerName`),
capabilities `{agentOptions, agentPreset, outputSchema, depthLimit}` all true
(`dsh-subagent-spawn-in-process/src/index.ts:12-16,29-40`). It implements `prepareContinuable`
only, so `startActivation` routes to `manager.startLocal` (`dsh-subagent/src/index.ts:277-286`),
which snapshots descriptor `mode: 'continuable'` (`manager.ts:343-355`) and returns a guaranteed
`messageId` for reserved/generated child ids. Returned: `childId`, `name`, `messageId?`,
`result: Promise<SubagentResult>`, `dispose(): Promise<void>` (`types.ts:49-66`).
`SubagentResult` = `{ output: ContentBlock[], structured?, diagnostic?, stopReason }`
(`types.ts:260-286`). `delivery:'caller'` returns the result to the caller only; `'parent'` also
notifies the parent model (`types.ts:44-45`). Cancellation: `spec.signal` aborts startup before
publish or the published run afterwards (`types.ts:162-169`); `dispose()` stops/releases only that
activation (`types.ts:64-65`). Parent must be the exact live agent (`index.ts:274-276`).
Swallowed race to avoid: always `await activation.result` in a `finally { await activation.dispose() }`.

```js
async function startSeat(ctx, { parent, prompt, agentOptions, cwd, signal }) {
  const activation = await ctx.subagents.startActivation({
    provider: 'spawn', label: 'council seat', delivery: 'caller',
    parent, signal, prompt: [{ type: 'text', text: prompt }],
    ...(cwd === undefined ? {} : { cwd }),
    ...(agentOptions === undefined ? {} : { agentOptions }),
  })
  try {
    const result = await activation.result
    return { childSessionId: activation.childId, name: activation.name, messageId: activation.messageId, result }
  } finally {
    await activation.dispose()
  }
}
```
USE: `await ctx.subagents.startActivation({ provider: 'spawn', delivery: 'caller', parent, signal, prompt: [{type:'text',text}], agentOptions: { provider, model, reasoningEffort }, cwd })`; wrap `prompt.agentOptions` exactly and mirror native semantics: route change without explicit effort clears inherited effort (`dsh-subagent/src/child-agent.ts:113-134`). Optional `outputSchema` on start is refused for providers without the capability (`index.ts:589`).

## A4 — Settings persistence

There is **no plugin-owned settings store service**. `ctx.settings` = `SettingsForms`, forms over
Cordis profile patches for Loader entries (namespace-scoped, revisioned)
(`dsh-settings/src/index.ts:39-43,223`), not a runtime key-value API. `ctx.storage` is a backend
registry hub with KV facets but no mounted file backend assumed
(`dsh-storage/src/index.ts:47-63`, `backend.ts:20-27`). Local plugins persist their own JSON file:
`$DSH_HOME` else `~/.dsh`, atomic temp+rename, 0o600 (`dsh-plugin-jev/lib/store.js:20-25,31-50,350-351`;
same home rule in `dsh-home-paths/src/index.ts:135,160`). Resolve `DSH_HOME` from `process.env`
(also `ctx.get('profileContext')?.home` when present — `dsh-plugin-mcp-settings/lib/index.js:36-42`).

```js
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { homedir } from 'node:os'

export function resolveHome(env = process.env) {
  const configured = typeof env.DSH_HOME === 'string' ? env.DSH_HOME.trim() : ''
  return resolve(configured !== '' ? configured : join(homedir(), '.dsh'))
}
export function settingsFile(home = resolveHome()) { return join(home, 'council-review', 'settings.json') }
export function readSettings(file = settingsFile()) {
  try { return JSON.parse(readFileSync(file, 'utf8')) } catch (error) { if (error.code === 'ENOENT') return {}; throw error }
}
export function writeSettings(value, file = settingsFile()) {
  mkdirSync(dirname(file), { recursive: true })
  const temp = `${file}.tmp-${process.pid}.${Date.now()}`
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
  renameSync(temp, file)
}
```
USE: own JSON store at `$DSH_HOME/council-review/settings.json` with atomic temp+rename; merge defaults host-side; return 400 with field errors from `POST /config` rather than throwing into the tool.

## A5 — Plugin HTTP routes

Primary: `ctx.connection.fetch.register(route): () => Promise<void>`
(`dsh-client-connection/src/rpc-host.ts:168-176`); `ConnectionFetchRoute` = `{ path, methods,
requestBody: 'buffered' | <streaming mode>, fetch(request: Request): Promise<Response> }`
(`rpc-host.ts:153-166`). **`path` is the full pathname matched against `url.pathname`** and the
route lives on the shared `/api` channel (`API_PATH = '/api'`, `api-path.ts:8`; lookup
`rpc-host.ts:212-217`). Real plugins register `/api/plugins/<name>/...`
(`dsh-plugin-compact-to-here/lib/index.js:51-67`, `dsh-plugin-balance/lib/index.js:391-407`).
Path validation: must start with `/api/`, every later segment `^[A-Za-z0-9_$.-]+$`, **no path
parameters and no prefix matching** (`assertFetchRoute` -> `endpointFromPath`,
`rpc-host.ts:361-370,401-412`). So `GET /runs/<runId>` from CONTRACTS §7 cannot be an exact route:
use `GET /runs?runId=<id>` (or register one exact route per run id and dispose it on retention).
**CONTRACTS §7 delta:** client `ROUTE_BASE` must be `/api/plugins/dsh-plugin-council-review`
(the contract's `/plugins/.../api` is missing the `/api` prefix and would 404); the host registers
exact paths below it.
The shared handler has already applied the Host/Origin fence + browser authentication; exact
routes are **owner-only** (other principals get 403) and bypass Gateway access checks
(`rpc-host.ts:211-218`; doc `dsh-plugin-mcp-settings/lib/index.js:9-14`). Service arrives late in
the bundle: register through `ctx.inject(['connection'], connCtx => ...)`
(`dsh-plugin-mcp-settings/lib/index.js:81-105`). Duplicate exact path throws (`rpc-host.ts:245-247`).
Alternative: `ctx.webServer.register({ kind: 'exact', path, handler(req,res) })` — raw Node
request/response, no auth fence (`dsh-host-webserver/src/index.ts:49-63,445-452`); used for
self-authenticated/SSE routes (`dsh-plugin-balance/lib/index.js:302-303`), **not** for our JSON API.

```js
ctx.inject(['connection'], (connCtx) => {
  const base = '/api/plugins/dsh-plugin-council-review'
  connCtx.connection.fetch.register({
    path: `${base}/config`, methods: ['GET'], requestBody: 'buffered',
    fetch: async () => Response.json({ config: readSettings(), catalog: catalogCache() }),
  })
  connCtx.connection.fetch.register({
    path: `${base}/run`, methods: ['GET', 'POST'], requestBody: 'buffered',
    fetch: async (request) => {
      let body = undefined
      if (request.method === 'POST') {
        try { body = await request.json() } catch { return Response.json({ ok: false, error: 'invalid JSON body' }, { status: 400 }) }
      }
      const runId = body?.runId ?? new URL(request.url).searchParams.get('runId')
      if (typeof runId !== 'string' || runId === '') return Response.json({ ok: false, error: 'runId is required' }, { status: 400 })
      const run = getRun(runId)
      return run === undefined ? Response.json({ ok: false, error: 'unknown run' }, { status: 404 }) : Response.json({ run })
    },
  })
})
```
USE: `ctx.inject(['connection'], c => c.connection.fetch.register({ path: '/api/plugins/dsh-plugin-council-review/<name>', methods, requestBody: 'buffered', fetch: async request => Response.json(body, { status }) }))`; one exact path per endpoint (ids via query/body, never a path segment); 400 bad JSON/fields, 404 unknown run; keep the disposer.

## A6 — In-process load test (stub ctx)

No shipped DSH test harness or `*.test.ts` exists under the installed packages (0 matches for
`@deepseek-ai/*/src/*.test.ts`); local plugins test `apply` with hand-written stubs
(`dsh-plugin-jev/test/*.test.mjs` exercise pure helpers, `node --test`). Cordis contract:
`ctx.effect(fn)` runs `fn` immediately and adopts its returned disposer/generator
(`cordis/src/fiber.ts:10,69-80`); `ctx.inject(deps, cb)` calls `cb` only when all named services
exist; `ctx.get(name)` is optional lookup; `ctx.logger` is a `LoggerService`
(`cordis/src/context.ts:27-28,81`); `ctx.on(event, fn)` returns an unsubscriber.

```js
export function createStubCtx(overrides = {}) {
  const disposers = []
  const services = {
    tools: { register: () => () => {} },
    subagents: { startActivation: async () => { throw new Error('no scripted activation') } },
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async (provider, model) => ({ provider, id: model, name: model }) },
    sessionProjections: { register: async () => ({ stateOf: () => null, dispose: async () => {} }) },
    connection: { fetch: { register: () => async () => {} } },
    webServer: { register: () => () => {} },
    ...overrides.services,
  }
  const ctx = {
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    get: name => services[name],
    inject: (names, callback) => { if (names.every(name => services[name] !== undefined)) callback(ctx); return () => {} },
    on: () => () => {},
    effect(fn, _label) { const dispose = fn(); if (typeof dispose === 'function') disposers.push(dispose); return typeof dispose === 'function' ? dispose : () => {} },
    ...overrides.ctx,
  }
  return { ctx, services, disposers }
}
```
USE: stub object exposing `tools.register`, `subagents.startActivation` (scripted deferred results), `llm`, `sessionProjections.register`, `connection.fetch.register`, `webServer.register`, `effect`, `inject`, `get`, `on`, `logger`; call `await apply(ctx, config)` then invoke the captured tool and assert cleanup by running every collected disposer.

## A7 — Live updates

Host->browser push is a single, application-owned forwarded-event stream: the allowlist is a
`const` in `dsh-api-remotes/src/remote-events.ts:24-60` (session/llm/settings/plugin events only),
the gateway accepts **one** source (`dsh-api-gateway/src/index.ts:352-358`; a second registration
throws), and plugins cannot add entries. So plugin state is **polled**. CONTRACTS'
`GET /progress?runId=&afterSeq=` matches this. (`webServer.register` may hold a response open for
SSE — `dsh-host-webserver/src/index.ts:55-59` — but only if you own auth yourself; don't.)

```js
// GET /progress: monotonic per-run seq; client polls while the room is open.
function progressHandler(runStore) {
  return async (request) => {
    const url = new URL(request.url)
    const runId = url.searchParams.get('runId')
    const afterSeq = Number.parseInt(url.searchParams.get('afterSeq') ?? '0', 10)
    if (runId === null || runId === '' || !Number.isSafeInteger(afterSeq) || afterSeq < 0) {
      return Response.json({ ok: false, error: 'runId and afterSeq are required' }, { status: 400 })
    }
    const run = runStore.get(runId)
    if (run === undefined) return Response.json({ ok: false, error: 'unknown run' }, { status: 404 })
    const events = run.timeline.filter(event => event.seq > afterSeq)
    return Response.json({ seq: events.length === 0 ? afterSeq : events[events.length - 1].seq, events })
  }
}
```
USE: interval polling of `GET /progress?runId=&afterSeq=` returning only later `timeline` events; do NOT expect a plugin event to reach `ctx.remote.$on` (allowlist is not extensible).

## A8 — Child session history in the browser

The native resource protocol is `subagentchat`; address
`dsh-resource://subagentchat/session/<encodeURIComponent(childSessionId)>?parent=<parentSessionId>&mode=<mode>`
(`dsh-client-ui-subagent/src/client/sidebar-chat/index.tsx:20-23,51-58`). `mode` must be exactly
`one-shot | continuable | unknown` (`parseSubagentChatAddress` rejects anything else,
`index.tsx:63-90`). Spawn children are created through `manager.startLocal` with descriptor
`mode: 'continuable'` (`dsh-subagent/src/manager.ts:343-355`) — so seat addresses use
**`mode=continuable`**, not the provider name. `parent` is the direct parent session id (the
calling session). Opening uses `sessions.retain(address, { source, signal })`; a missing/unreadable
child makes retain fail and the resource throws, so show an explicit unavailable state per seat
(`dsh-api-session-controller/src/client/sessions/service.ts:301-314`). Persistence caveat:
`delivery:'caller'` activations only *use* `sessionPersistence` if present, while `'parent'`
requires it (`dsh-subagent/src/manager.ts:334,1335-1343`); the shipped JSONL backend
`dsh-session-persistence-jsonl` is normally mounted, so caller-delivery histories are available
after reload. If no persistence backend is loaded, child sessions are not durable — mark
`openable: false`.

```js
function seatChatAddress({ childSessionId, parentSessionId }) {
  const query = new URLSearchParams({ parent: parentSessionId, mode: 'continuable' })
  return `dsh-resource://subagentchat/session/${encodeURIComponent(childSessionId)}?${query.toString()}`
}
// run detail persisted per seat session; client opens with ctx.uiWorkspace/sidebar resource APIs
// { seatId, round, childSessionId, parentSessionId, mode: 'continuable', available: true }
```
USE: emit `mode: 'continuable'` + `parentSessionId` per seat session and open
`dsh-resource://subagentchat/session/<child>?parent=<parent>&mode=continuable`; render an
unavailable state when the child session cannot be retained.

## A9 — TRAPS

1. **`parameters` is raw JSON Schema, not validated for you.** `execute` must reject missing/typed
   args itself; the executor only parses JSON (`dsh-tools/src/contracts.ts:30-40`; local mirror
   `dsh-plugin-chrome-controller/lib/index.js:1283-1301`).
2. **`output` is mandatory and schema-restricted.** Missing `output.schema/render` throws at
   register; only the enforced subset is accepted (no `$ref`, `anyOf`, `minimum`, patterns; single
   `type`, `oneOf`, `properties/required/additionalProperties/items/enum/const/description/title/default/examples`),
   object-rooted for `outputSchema` (`dsh-tools/src/json-schema.ts:1-8,397-405`).
3. **Duplicate tool names throw** in one scope (`dsh-tools/src/index.ts:88-99`); the disposer must
   run on unload or a reload of the plugin keeps the name occupied.
4. **`exec.signal` is cooperative.** The executor never hard-kills same-process code; forward the
   signal into activations/awaits or a cancelled tool hangs
   (`dsh-tools/src/contracts.ts:30-36`; `dsh-plugin-chrome-controller/lib/index.js:942`).
5. **Route path is the full pathname starting with `/api/`, exact only** (`/api/plugins/...`), no
   path parameters/prefixes; register through `ctx.inject(['connection'], ...)` because Connection
   mounts in a later layer; a duplicate path throws (`dsh-client-connection/src/rpc-host.ts:212-247,361-370`).
   A path without `/api` is never matched by the shared handler.
6. **Exact fetch routes are owner-only and bypass Gateway access checks** — never put a route
   there that you expect another principal to reach (`rpc-host.ts:211-218`).
7. **Inherited route can be absent before the first request:** `requestHeader()` is undefined
   before a model request; fall back to `parent.options` (`dsh-subagent/src/child-agent.ts:69-77`).
8. **Explicit child selection needs provider+model together and route authorization;** passing
   only an effort, or a catalog route outside the session policy, must fail — mirror
   `dsh-tool-subagent/src/model-selection.ts:120-158`.
9. **Activation count is capped.** Excess starts reject with
   `ACTIVATION_LIMIT_REACHED` from the shared pool (`dsh-subagent/src/activation.ts:20-35`); the
   pool is shared by every child of the calling agent, so concurrent councils can exhaust it even
   with a low `concurrency`. Treat the rejection as a queueing condition — retry with backoff and
   only fail the seat after the retry budget (`lib/host/run.js` `CAPACITY_RETRY_POLICY`); the seat
   weight stays in the denominator only for a genuine failure.
10. **Cancellation races:** `spec.signal` aborts startup or cancels the published run; `result`
    rejects on failure and `dispose()` can reject on teardown — always `finally { await dispose() }`
    and never reject the tool call because a seat was cancelled; return a report with `cancelled`
    (`dsh-subagent/src/types.ts:49-66,162-169`; `dsh-tools/src/contracts.ts:30-40`).
11. **Delegation depth default is 1** for the native tool path (`dsh-subagent/src/index.ts:196`);
    raw `startActivation` without `maxDepth` is uncapped, but a council run inside a subagent must
    not assume it can delegate again — catch `SubagentDepthError` (`child-agent.ts:33-47`).
12. **Projection key sharing is definition-sensitive:** same key requires equal `stateVersion` and
    `wire.summary`, and the first registered definition wins
    (`dsh-session-projection/src/index.ts:404-419`); copy the native policy fold exactly if you
    register `subagentModelSelectionPolicy` yourself.
13. **No cross-package imports from plugin code.** Inline helpers; never `import '@deepseek-ai/...'`
    (0 hits across local plugins; no resolvable `node_modules` from the plugin dir).
