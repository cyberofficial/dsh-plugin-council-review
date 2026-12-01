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
  buildCatalog, effectiveAllowedRoutes, service,
} from './host/models.js'
import { createActiveRuns } from './host/active-runs.js'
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
export const inject = ['tools', 'skills', 'subagents', 'llm', 'sessionProjections', 'connection']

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
    rounds: { type: 'integer', description: 'Round limit override for this run' },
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
  },
  required: ['runId', 'status', 'rounds', 'report', 'summary'],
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
  return {
    ...input,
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
      + 'recommendation only; it grants no permissions. Code review returns a patch by default.',
    parameters: TOOL_PARAMETERS,
    output: {
      schema: TOOL_OUTPUT_SCHEMA,
      render(_args, value) {
        const text = isPlainObject(value) && typeof value.report === 'string'
          ? value.report
          : 'Council Review produced no report.'
        return [{ type: 'text', text }]
      },
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const agent = exec?.agent
      if (agent === undefined || agent === null) {
        throw new Error('council_review requires a calling agent; it cannot run without an active session')
      }
      // One private controller per run: the room's Cancel action aborts it, and
      // a cancelled turn (exec.signal) forwards into it. The run still returns a
      // cancelled report instead of throwing.
      const controller = new AbortController()
      const forward = () => controller.abort('council run cancelled with the turn')
      if (exec.signal !== undefined) {
        if (exec.signal.aborted) forward()
        else exec.signal.addEventListener('abort', forward, { once: true })
      }
      try {
        const result = await runCouncil({
          ctx,
          agent,
          args: toRunArgs(args),
          config,
          signal: controller.signal,
          onStarted: ({ run }) => {
            if (runs !== undefined && typeof runs.begin === 'function') runs.begin(run.runId, controller)
          },
        })
        if (runs !== undefined && typeof runs.end === 'function') runs.end(result.runId)
        return {
          runId: result.runId,
          status: result.status,
          rounds: result.rounds,
          report: result.report,
          summary: result.summary,
        }
      } finally {
        if (exec.signal !== undefined) exec.signal.removeEventListener('abort', forward)
      }
    },
  }
}

/**
 * Route dependencies: live catalog plus the configured allowlist.
 * @param {{ ctx: object, config?: object }} input
 * @returns {Record<string, unknown>} route deps
 */
function routeDeps({ ctx, config = {}, runs }) {
  const home = config?.home
  return {
    home,
    runs,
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
    await finalizeInterruptedRuns({ home: config?.home })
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
