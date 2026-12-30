/**
 * Council Review — Cordis plugin entry (§6 of docs/CONTRACTS.md).
 *
 * Registers exactly three things and does nothing else:
 *   1. the `council_review` tool (host orchestrator in `lib/host/run.js`);
 *   2. the same-origin plugin API routes (`/api/plugins/dsh-plugin-council-review/*`);
 *   3. settings/catalog readers used by those routes.
 *
 * The browser half is the prebuilt `lib/client.js` referenced by `dsh.client`;
 * nothing here imports the client. `apply()` performs no disk I/O and starts no
 * child activation, so a plugin-load test can use a plain stub Context.
 */

import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { PROMPT_PLACEHOLDERS } from './engine/prompts.js'
import {
  buildCatalog, effectiveAllowedRoutes, service, sessionIdOf,
} from './host/models.js'
import { createActiveRuns } from './host/active-runs.js'
import { checkAdmission, deliverCompletion } from './host/background.js'
import { registerCouncilRoutes } from './host/routes.js'
import { runCouncil } from './host/run.js'
import { finalizeInterruptedRuns } from './host/run-store.js'
import { defaultSettings, loadSettings, patchSettings } from './host/settings-store.js'

/** Cordis plugin name (must equal the package name for the client module host). */
export const name = 'dsh-plugin-council-review'

/** Runtime skill name the model loads before calling the council. */
export const SKILL_NAME = 'council-review'

/**
 * Every skill this plugin registers. The entry skill is user- and
 * model-invocable; the three role protocols are model-only (a seat, compiler or
 * worker child loads them from its task message, they are not a user workflow).
 */
export const SKILL_FILES = Object.freeze([
  Object.freeze({ path: 'council-review/SKILL.md', name: SKILL_NAME, userInvocable: true }),
  Object.freeze({ path: 'council-review-seat/SKILL.md', name: 'council-review-seat', userInvocable: false }),
  Object.freeze({ path: 'council-review-compiler/SKILL.md', name: 'council-review-compiler', userInvocable: false }),
  Object.freeze({ path: 'council-review-worker/SKILL.md', name: 'council-review-worker', userInvocable: false }),
])

/**
 * Parse the bundled SKILL.md frontmatter (`name`, `description`, `whenToUse`).
 * @param {string} text - SKILL.md contents
 * @param {string} path - skill path reported to the registry
 * @returns {Record<string, unknown>} registration accepted by `ctx.skills.register`
 */
export function parseSkill(text, path, options = {}) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/u.exec(text)
  if (match === null) throw new Error('council-review skill requires YAML frontmatter')
  const metadata = {}
  for (const line of match[1].split(/\r?\n/u)) {
    const field = /^(name|description|whenToUse):\s*(.+)$/u.exec(line)
    if (field !== null) metadata[field[1]] = field[2].trim().replace(/^['"]|['"]$/gu, '')
  }
  if (typeof metadata.name !== 'string' || typeof metadata.description !== 'string') {
    throw new Error('council-review skill frontmatter requires name and description')
  }
  return {
    name: metadata.name,
    description: metadata.description,
    ...(metadata.whenToUse === undefined ? {} : { whenToUse: metadata.whenToUse }),
    content: match[2].trimStart(),
    path,
    source: 'runtime',
    invocation: {
      modelInvocable: true,
      userInvocable: options.userInvocable === undefined ? true : options.userInvocable === true,
    },
  }
}

/** Services this plugin actually consumes; optional ones are read with `ctx.get`. */
// subagentModelSelection is optional and read defensively via ctx.get/service(),
// so it is intentionally absent from the required inject list.
export const inject = ['tools', 'skills', 'subagents', 'llm', 'connection']

/**
 * Read and register the bundled council-review skill.
 * The skill is the user-facing entry point: the model loads it, then calls
 * `council_review`, whose tool row and Council Room stream live in the chat.
 * @param {object} ctx - host context (or a compatible stub)
 * @returns {Promise<boolean>} whether the skill was registered
 */
export async function registerCouncilSkill(ctx) {
  const skills = service(ctx, 'skills')
  if (skills === undefined || typeof skills.register !== 'function') return false
  for (const file of SKILL_FILES) {
    const text = await readFile(new URL(`../skills/${file.path}`, import.meta.url), 'utf8')
    skills.register(parseSkill(text, `skills/${file.path}`, { userInvocable: file.userInvocable }))
  }
  return true
}

/** Model-facing tool name. */
export const TOOL_NAME = 'council_review'

/** One route object accepted by the `models` tool parameter. */
const ROUTE_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  properties: {
    provider: { type: 'string' },
    model: { type: 'string' },
    reasoning_effort: { type: 'string' },
  },
  required: ['provider', 'model'],
})

/** `council_review` tool parameters (§6). */
export const TOOL_PARAMETERS = Object.freeze({
  type: 'object',
  additionalProperties: false,
  properties: {
    proposal: { type: 'string', description: 'Proposal text or code change description to review' },
    diff: { type: 'string', description: 'Optional supplied unified diff / code change under review' },
    outcome: { type: 'string', description: 'Intended outcome the revision must achieve' },
    acceptance_criteria: { type: 'array', items: { type: 'string' } },
    mode: { type: 'string', enum: ['proposal', 'code', 'qa', 'auto'] },
    council_size: { type: 'integer', description: 'Odd seat count; omit to let the lead choose' },
    rounds: { type: 'integer', description: 'Round limit override for this run; 0 lets the lead decide automatically' },
    models: {
      type: 'object',
      additionalProperties: false,
      properties: {
        lead: ROUTE_SCHEMA,
        reviewer: ROUTE_SCHEMA,
        security: ROUTE_SCHEMA,
        compiler: ROUTE_SCHEMA,
        worker: ROUTE_SCHEMA,
      },
    },
    agents: {
      type: 'array',
      items: { type: 'string' },
      description: 'Seat-agent ids from Settings to seat this council, in order. Omit to seat every '
        + 'enabled agent. A custom agent may carry its own model; the security seat is always fixed.',
    },
    authorized_paths: { type: 'array', items: { type: 'string' } },
    focus: { type: 'string' },
    directory: {
      type: 'string',
      description: 'Absolute path of the repository or folder under review. Every council child starts here; '
        + 'relative paths resolve against the session directory. Omit to use the session working directory.',
    },
    run_id: { type: 'string', description: 'Continue/report an existing run (internal)' },
  },
  required: ['proposal', 'outcome'],
})

/** Canonical tool output value (`output.schema`). */
export const TOOL_OUTPUT_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  properties: {
    runId: { type: 'string' },
    status: { type: 'string' },
    rounds: { type: 'integer' },
    report: { type: 'string' },
    summary: { type: 'string' },
    background: { type: 'boolean' },
  },
  required: ['runId', 'status', 'rounds', 'report', 'summary', 'background'],
})

/** @param {unknown} value @returns {boolean} */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Translate tool arguments into orchestrator arguments.
 * @param {unknown} args - validated model arguments
 * @returns {Record<string, unknown>} orchestrator arguments
 */
export function toRunArgs(args) {
  const input = isPlainObject(args) ? args : {}
  const models = {}
  if (isPlainObject(input.models)) {
    for (const [role, route] of Object.entries(input.models)) {
      if (!isPlainObject(route)) continue
      models[role] = {
        provider: route.provider,
        model: route.model,
        ...route.reasoning_effort === undefined && route.reasoningEffort === undefined
          ? {}
          : { reasoningEffort: route.reasoning_effort ?? route.reasoningEffort },
      }
    }
  }
  const agents = Array.isArray(input.agents)
    ? input.agents
      .filter(agentId => typeof agentId === 'string' && agentId.trim() !== '')
      .map(agentId => agentId.trim())
    : undefined
  // `background` is not part of the run recipe: run mode is a settings choice and
  // a caller-supplied value (stale prompt, direct call) is ignored, never honored.
  const { background: _ignoredBackground, ...rest } = input
  return {
    ...rest,
    ...agents === undefined ? {} : { agents },
    ...Object.keys(models).length === 0 ? {} : { models },
  }
}

/**
 * Build the `council_review` tool definition bound to one host context.
 * @param {{ ctx: object, config?: object }} input
 * @returns {Record<string, unknown>} tool definition
 */
export function createCouncilTool({ ctx, config = {}, runs }) {
  return {
    name: TOOL_NAME,
    description:
      'Run a weighted Council Review over a proposal or code change: a lead plans an odd council, '
      + 'independent seats review the same revision, their weighted votes are tallied (security seat '
      + 'carries double weight; approval needs strictly more than 75% of the full assigned weight), a '
      + 'compiler consolidates findings, and a worker revises for the next bounded round. Returns the '
      + 'run id, terminal status, markdown report and a one-line summary. Council approval is a '
      + 'recommendation only; it grants no permissions. Code review returns a patch by default. '
      + 'The run mode (foreground/background) and all time limits are configured in Settings; the '
      + 'caller cannot choose the mode, set a timeout, or cancel the run for taking too long — let it run its course.',
    parameters: TOOL_PARAMETERS,
    output: {
      schema: TOOL_OUTPUT_SCHEMA,
      render(_args, value) {
        // A background run has no report yet: fall back to its summary so the
        // tool row never renders as an empty result.
        const report = isPlainObject(value) && typeof value.report === 'string' ? value.report : ''
        const summary = isPlainObject(value) && typeof value.summary === 'string' ? value.summary : ''
        const text = report !== '' ? report : summary !== '' ? summary : 'Council Review produced no report.'
        return [{ type: 'text', text }]
      },
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const agent = exec?.agent
      if (agent === undefined || agent === null) {
        throw new Error('council_review requires a calling agent; it cannot run without an active session')
      }
      const runArgs = toRunArgs(args)
      const settings = isPlainObject(config?.settings)
        ? config.settings
        : await loadSettings({ home: config?.home })
      const backgroundSettings = isPlainObject(settings.background) ? settings.background : {}
      const maxConcurrent = Number.isInteger(backgroundSettings.maxConcurrent) ? backgroundSettings.maxConcurrent : 64
      const sessionId = sessionIdOf(agent)
      const activeRunIds = runs !== undefined && typeof runs.listForSession === 'function'
        ? runs.listForSession(sessionId)
        : []
      const admission = checkAdmission({ activeCount: activeRunIds.length, maxConcurrent, activeRunIds })
      if (admission.ok !== true) throw new Error(admission.message)

      // One private controller per run: the room's Cancel action aborts it. In
      // FOREGROUND mode a cancelled turn (exec.signal) also forwards into it; in
      // BACKGROUND mode the tool returns immediately, so exec.signal must NOT own
      // the run lifetime — the run outlives the turn.
      // The run mode is a deployment setting (Settings -> Runtime -> Background
      // councils), never a tool argument: the calling model cannot force
      // foreground/background nor impose a timeout. The plugin's own time
      // controls are the round limit / auto rounds and the fallback time limit.
      const controller = new AbortController()
      const requestedBackground = backgroundSettings.defaultMode === 'background'
      const detached = requestedBackground === true
      const forward = () => controller.abort('council run cancelled with the turn')
      if (!detached && exec.signal !== undefined) {
        if (exec.signal.aborted) forward()
        else exec.signal.addEventListener('abort', forward, { once: true })
      }
      try {
        if (detached) {
          // Background: start the run, return the run id immediately, and let the
          // detached promise deliver the completion message when it ends.
          let startedRunId = ''
          let startedError = null
          const promise = runCouncil({
            ctx,
            agent,
            args: runArgs,
            config,
            signal: controller.signal,
            detached: true,
            onStarted: ({ run }) => {
              startedRunId = run.runId
              if (runs !== undefined && typeof runs.begin === 'function') runs.begin(run.runId, controller, sessionId)
            },
            onTerminal: async (result) => {
              if (runs !== undefined && typeof runs.end === 'function') runs.end(result.runId)
              await persistRunRecord(result.run, config)
              if (backgroundSettings.notifyOnComplete !== false) {
                const delivery = await deliverCompletion({
                  ctx,
                  run: result.run,
                  maxChars: backgroundSettings.completionMessageMaxChars ?? 20_000,
                  createUserMessage: createUserMessageFn(ctx),
                  // The exact calling agent: no service lookup, so Cordis strict
                  // access can never silently break completion delivery.
                  agent,
                  delivery: backgroundSettings.completionDelivery,
                })
                if (delivery.delivered !== true) {
                  result.run.completionDeliveryError = delivery.reason ?? 'delivery failed'
                  warn(ctx, `council review ${result.run.runId}: completion not delivered (${delivery.reason ?? 'unknown'})`)
                }
                await persistRunRecord(result.run, config)
              }
            },
          }).catch((error) => {
            startedError = error
            if (runs !== undefined && typeof runs.end === 'function' && startedRunId !== '') runs.end(startedRunId)
          })
          // Wait only until the run is registered (or fails synchronously), so the
          // tool row can report the real run id.
          await Promise.race([promise, waitForStarted(() => startedRunId, () => startedError)])
          if (startedError !== null) throw startedError
          if (startedRunId === '') throw new Error('council run did not start')
          void promise
          return {
            runId: startedRunId,
            status: 'running',
            rounds: 0,
            report: '',
            summary: `Council Review ${startedRunId} started in the background. Open the Council Room to watch progress; a completion message with the report will arrive in this chat when it finishes.`,
            background: true,
          }
        }
        const result = await runCouncil({
          ctx,
          agent,
          args: runArgs,
          config,
          signal: controller.signal,
          onStarted: ({ run }) => {
            if (runs !== undefined && typeof runs.begin === 'function') runs.begin(run.runId, controller, sessionId)
          },
        })
        if (runs !== undefined && typeof runs.end === 'function') runs.end(result.runId)
        return {
          runId: result.runId,
          status: result.status,
          rounds: result.rounds,
          report: result.report,
          summary: result.summary,
          background: false,
        }
      } finally {
        if (!detached && exec.signal !== undefined) exec.signal.removeEventListener('abort', forward)
      }
    },
  }
}

/** Poll briefly until onStarted fired or the run failed synchronously. */
function waitForStarted(getRunId, getError) {
  return new Promise((resolve) => {
    const startedAt = Date.now()
    const tick = () => {
      if (getRunId() !== '' || getError() !== null || Date.now() - startedAt > 10_000) return resolve()
      setTimeout(tick, 25)
    }
    tick()
  })
}

/**
 * Resolve `createUserMessage` without a static dependency on the llm package:
 * prefer the host service export when present, else build the plain message
 * object the inbox accepts.
 *
 * The fallback MUST include `role: 'user'`: the agent appends this object
 * verbatim as a `user/message` session event, and history loading validates
 * that event's data as an identified UserMessage (role "user" plus id, source
 * and content). An object without `role` is written without complaint, then
 * the whole session refuses to load with `message must have role "user"`.
 *
 * The `llm` service itself has no `createUserMessage` method — it is a
 * module-level export of `@deepseek-ai/dsh-llm`, which this dynamically
 * loaded plugin must not import statically (it has no package dependency on
 * the harness). So this fallback is the normal production path, not an edge
 * case.
 * @param {object} ctx - host context
 * @returns {(input: { content: object[], source: object, role?: string }) => unknown} factory
 */
function createUserMessageFn(ctx) {
  const llm = typeof ctx?.get === 'function' ? safeGet(ctx, 'llm') : ctx?.llm
  if (llm !== undefined && typeof llm.createUserMessage === 'function') {
    return input => ({ role: 'user', ...llm.createUserMessage(input) })
  }
  return input => ({
    ...input,
    id: `council-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    role: 'user',
  })
}

/**
 * Best-effort warning line; a missing logger must never break a run.
 * @param {object} ctx - host context
 * @param {string} message - warning text
 */
function warn(ctx, message) {
  try { ctx?.logger?.warn?.(message) } catch { /* logging is optional */ }
}

/** @param {object} ctx @param {string} name @returns {unknown} */
function safeGet(ctx, name) {
  try { return ctx.get(name) } catch { return undefined }
}

/** Persist a run record after a detached completion, best-effort. */
async function persistRunRecord(run, config) {
  try {
    const { writeRun } = await import('./host/run-store.js')
    await writeRun(run, { home: config?.home })
  } catch {
    // Persistence is best-effort here; the orchestrator already persisted.
  }
}

/**
 * Route dependencies: live catalog plus the configured allowlist.
 * @param {{ ctx: object, config?: object }} input
 * @returns {Record<string, unknown>} route deps
 */
function routeDeps({ ctx, config = {}, runs, sessionId }) {
  const home = config?.home
  return {
    home,
    runs,
    activeCouncilCount: sessionId !== undefined && runs !== undefined && typeof runs.countForSession === 'function'
      ? () => runs.countForSession(sessionId)
      : () => (runs !== undefined && typeof runs.size === 'function' ? runs.size() : 0),
    catalog: () => buildCatalog(ctx),
    allowedRoutes: async (settings) => {
      const routes = effectiveAllowedRoutes({ policyRoutes: null, settings })
      return routes === undefined ? null : routes
    },
  }
}

/**
 * Register the host half on a Cordis Context (or a compatible stub).
 *
 * Cordis treats a plugin `apply()` result as a disposer: a Promise resolving to
 * anything that is not a function/undefined/iterable throws `Invalid effect`
 * and fails the plugin activation (observed in DSH as "Problem: Invalid
 * effect"). The plugin entry therefore resolves to `undefined`; the testable
 * registration summary lives in {@link registerHost}.
 *
 * @param {object} ctx - Cordis host context
 * @param {Record<string, unknown>} [config] - plugin config (`home` overrides the store root for tests)
 * @returns {Promise<void>} resolves to nothing, as Cordis requires
 */
export async function apply(ctx, config = {}) {
  await registerHost(ctx, config)
}

/**
 * Register the host contributions and report what was mounted.
 * @param {object} ctx - Cordis host context (or a compatible stub)
 * @param {Record<string, unknown>} [config] - plugin config (`home` overrides the store root for tests)
 * @returns {Promise<{ skill: boolean, tool: boolean, routes: number }>} registration summary
 */
export async function registerHost(ctx, config = {}) {
  const summary = { skill: false, tool: false, routes: 0 }
  /** @type {Array<() => void>} */
  const disposers = []

  // Run registry: the room's Cancel action and plugin unload abort live runs.
  const runs = createActiveRuns()
  disposers.push(() => runs.abortAll('plugin unloading'))

  // User-facing entry point: the `council-review` skill. The model loads it,
  // then calls the council_review tool; the tool row and room stream live.
  try {
    summary.skill = await registerCouncilSkill(ctx)
  } catch {
    // A malformed skill must not take the tool down with it.
    summary.skill = false
  }

  const tools = service(ctx, 'tools')
  if (tools !== undefined && typeof tools.register === 'function') {
    const disposeTool = tools.register(createCouncilTool({ ctx, config, runs }))
    if (typeof disposeTool === 'function') disposers.push(disposeTool)
    summary.tool = true
  }
  // Runs are in-memory while live: finalize any run a previous process left
  // mid-flight so the Council Room never shows a spinner that can never finish.
  try {
    const settings = await loadSettings({ home: config?.home }).catch(() => defaultSettings())
    const backgroundSettings = isPlainObject(settings?.background) ? settings.background : {}
    await finalizeInterruptedRuns({
      home: config?.home,
      onUndeliveredCompletion: async (run) => {
        if (backgroundSettings.notifyOnComplete === false) return false
        const outcome = await deliverCompletion({
          ctx,
          run,
          maxChars: backgroundSettings.completionMessageMaxChars ?? 20_000,
          createUserMessage: createUserMessageFn(ctx),
          delivery: backgroundSettings.completionDelivery,
        })
        if (outcome.delivered !== true) {
          warn(ctx, `council review ${run.runId}: startup re-delivery skipped (${outcome.reason ?? 'unknown'})`)
        }
        return outcome.delivered === true
      },
    })
  } catch {
    // Store failures must not block plugin activation.
  }

  const routeDisposers = registerCouncilRoutes(ctx, routeDeps({ ctx, config, runs }))
  for (const dispose of routeDisposers) {
    if (typeof dispose === 'function') disposers.push(dispose)
  }
  summary.routes = routeDisposers.length
  // Tie the registrations to the plugin fiber so unloading/HMR removes them.
  // A stub Context without `effect` simply skips this (tests clean up directly).
  if (disposers.length > 0 && typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      for (const dispose of disposers) {
        try { dispose() } catch { /* cleanup must not mask activation state */ }
      }
    }, 'dsh-plugin-council-review: registrations')
  }
  return summary
}

/** Named + default export for Cordis loaders that expect a module object. */
export default { name, inject, apply }

/** Re-exported facts used by tests and docs. */
export { defaultSettings, loadSettings, patchSettings, PROMPT_PLACEHOLDERS }
