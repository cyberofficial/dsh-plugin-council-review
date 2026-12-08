/**
 * Council Review plugin API routes (§7 of docs/CONTRACTS.md, as amended by
 * RESEARCH-HOST A5: exact `connection.fetch` routes whose full pathname starts
 * with `/api/`, no path parameters).
 *
 *   base = /api/plugins/dsh-plugin-council-review
 *   GET|POST /config
 *   GET      /runs            -> { runs }            (?sessionId= filters)
 *   GET      /runs?runId=<id> -> { run }             (no /runs/<id> path)
 *   GET      /progress?runId=<id>&afterSeq=<n> -> { seq, events }
 *   POST     /cancel          body { runId } -> { cancelled: true } (active runs only)
 *
 * Same-origin authentication is applied by the shared `/api` channel before a
 * route handler runs; this module never weakens that fence and exposes no
 * credentials or prompt secrets.
 */

import { DEFAULT_AGENTS } from '../engine/council.js'
import { DEFAULT_PROMPTS, PROMPT_PLACEHOLDERS } from '../engine/prompts.js'
import { effectiveAllowedRoutes, service } from './models.js'
import { defaultSettings, loadSettings, patchSettings, saveSettings } from './settings-store.js'
import { listRuns, readRunIncludingLive, summarizeRun } from './run-store.js'

/** Exact route base registered on the shared `/api` channel. */
export const ROUTE_BASE = '/api/plugins/dsh-plugin-council-review'

/** Route suffixes, model-facing facts. */
export const ROUTE_PATHS = Object.freeze({
  config: `${ROUTE_BASE}/config`,
  runs: `${ROUTE_BASE}/runs`,
  progress: `${ROUTE_BASE}/progress`,
  cancel: `${ROUTE_BASE}/cancel`,
})

/** Exact route table: full path + methods. */
export const ROUTES = Object.freeze([
  Object.freeze({ path: ROUTE_PATHS.config, methods: Object.freeze(['GET', 'POST']) }),
  Object.freeze({ path: ROUTE_PATHS.runs, methods: Object.freeze(['GET']) }),
  Object.freeze({ path: ROUTE_PATHS.progress, methods: Object.freeze(['GET']) }),
  Object.freeze({ path: ROUTE_PATHS.cancel, methods: Object.freeze(['POST']) }),
])

/** @param {unknown} value @returns {boolean} */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * JSON response helper.
 * @param {unknown} body - JSON-serializable body
 * @param {number} [status] - HTTP status
 * @returns {Response} response
 */
export function jsonResponse(body, status = 200) {
  return Response.json(body, { status })
}

/** @param {string} message @param {number} [status] @returns {Response} error response */
export function errorResponse(message, status = 400) {
  return jsonResponse({ error: message }, status)
}

/**
 * Prompt placeholder metadata for the settings editor (§7 extension).
 * @returns {Record<string, string[]>} role → placeholder names
 */
export function promptPlaceholders() {
  const payload = {}
  for (const [role, placeholders] of Object.entries(PROMPT_PLACEHOLDERS)) {
    payload[role] = Array.isArray(placeholders) ? [...placeholders] : []
  }
  return payload
}

/**
 * Configured allowlist exposed to the settings editor. Route handlers have no
 * calling Session, so this is the admin configuration (extraAllowedRoutes plus
 * explicit role-model routes); null means "no explicit allowlist".
 * @param {Record<string, unknown>} settings - settings document
 * @returns {{ provider: string, model: string }[] | null} allowed routes
 */
export function configuredAllowedRoutes(settings) {
  const routes = effectiveAllowedRoutes({ policyRoutes: null, settings })
  return routes === undefined ? null : routes
}

/**
 * Read a JSON request body.
 * @param {Request} request - incoming request
 * @returns {Promise<{ ok: true, value: unknown } | { ok: false, error: string }>} parsed body
 */
async function readJsonBody(request) {
  try {
    const value = await request.json()
    return { ok: true, value }
  } catch {
    return { ok: false, error: 'invalid JSON body' }
  }
}

/**
 * Handle one plugin API request.
 * @param {Request} request - Fetch-shaped request
 * @param {{ home?: string, catalog?: () => Promise<object[]>, allowedRoutes?: (settings: object) => object[] | null, promptPlaceholders?: () => Record<string, string[]>, runs?: { cancel: (runId: string) => boolean } }} [deps]
 * @returns {Promise<Response>} JSON response
 */
export async function handleApiRequest(request, deps = {}) {
  const home = deps.home
  const url = new URL(request.url)
  const pathname = url.pathname
  const method = (request.method ?? 'GET').toUpperCase()
  try {
    if (pathname === ROUTE_PATHS.config) {
      if (method === 'GET') {
        const config = await loadSettings({ home })
        const catalog = typeof deps.catalog === 'function' ? await deps.catalog() : []
        const allowedRoutes = typeof deps.allowedRoutes === 'function'
          ? deps.allowedRoutes(config)
          : configuredAllowedRoutes(config)
        return jsonResponse({
          config,
          // The settings editor shows the shipped prompt for each role until the
          // user saves an override; `config.prompts[role] === null` means "use
          // this shipped text". Without it the editor can only say "default".
          defaults: { ...defaultSettings(), prompts: { ...DEFAULT_PROMPTS } },
          // Shipped seat-agent catalogue: the stable ids `config.agents.defaults`
          // toggles, with the display label and hint the editor renders.
          defaultAgents: DEFAULT_AGENTS.map(agent => ({ id: agent.id, name: agent.name, brief: agent.brief })),
          catalog,
          allowedRoutes,
          promptPlaceholders: typeof deps.promptPlaceholders === 'function'
            ? deps.promptPlaceholders()
            : promptPlaceholders(),
          // Live concurrency telemetry for the room header (N/M active councils).
          activeCouncils: typeof deps.activeCouncilCount === 'function' ? deps.activeCouncilCount() : 0,
          maxConcurrentCouncils: config.background?.maxConcurrent ?? 64,
        })
      }
      if (method === 'POST') {
        const body = await readJsonBody(request)
        if (!body.ok) return errorResponse(body.error, 400)
        const payload = isPlainObject(body.value) ? body.value : {}
        if (payload.config !== undefined && !isPlainObject(payload.config)) {
          return jsonResponse({ error: 'config must be an object', fields: [{ path: 'config', message: 'must be an object' }] }, 400)
        }
        if (payload.reset === true) {
          const saved = await saveSettings(defaultSettings(), { home })
          return jsonResponse({ config: saved, saved: true })
        }
        const result = await patchSettings(payload.config ?? {}, { home })
        if (result.ok !== true) {
          return jsonResponse({ error: 'invalid council settings', fields: result.errors }, 400)
        }
        return jsonResponse({ config: result.settings, saved: true })
      }
      return errorResponse('method not allowed', 405)
    }

    if (pathname === ROUTE_PATHS.runs && method === 'GET') {
      const runId = url.searchParams.get('runId')
      if (runId !== null && runId !== '') {
        const run = await readRunIncludingLive(runId, { home })
        if (run === null) return errorResponse('run not found', 404)
        return jsonResponse({ run })
      }
      const sessionId = url.searchParams.get('sessionId')
      const runs = await listRuns({ home })
      const filtered = sessionId === null || sessionId === ''
        ? runs
        : runs.filter(row => row.sessionId === sessionId)
      return jsonResponse({ runs: filtered })
    }

    if (pathname === ROUTE_PATHS.progress && method === 'GET') {
      const runId = url.searchParams.get('runId')
      if (runId === null || runId === '') return errorResponse('runId is required', 400)
      const rawAfter = url.searchParams.get('afterSeq')
      const afterSeq = rawAfter === null || rawAfter === '' ? 0 : Number.parseInt(rawAfter, 10)
      if (!Number.isInteger(afterSeq) || afterSeq < 0) return errorResponse('afterSeq must be a non-negative integer', 400)
      const run = await readRunIncludingLive(runId, { home })
      if (run === null) return errorResponse('run not found', 404)
      const timeline = Array.isArray(run.timeline) ? run.timeline : []
      const events = timeline.filter(event => isPlainObject(event) && typeof event.seq === 'number' && event.seq > afterSeq)
      const seq = Number.isInteger(run.seq) ? run.seq : events.length > 0 ? events[events.length - 1].seq : afterSeq
      return jsonResponse({ seq, events })
    }

    if (pathname === ROUTE_PATHS.cancel && method === 'POST') {
      const body = await readJsonBody(request)
      if (!body.ok) return errorResponse(body.error, 400)
      const runId = isPlainObject(body.value) && typeof body.value.runId === 'string' ? body.value.runId : ''
      if (runId === '') return jsonResponse({ error: 'runId is required', fields: [{ path: 'runId', message: 'must be a non-empty string' }] }, 400)
      const cancelled = deps.runs !== undefined && typeof deps.runs.cancel === 'function' ? deps.runs.cancel(runId) : false
      if (!cancelled) return errorResponse('no active run with that id', 404)
      return jsonResponse({ cancelled: true, runId })
    }

    return errorResponse('not found', 404)
  } catch (error) {
    return errorResponse(error instanceof Error ? error.message : String(error), 500)
  }
}

/**
 * Register the plugin API routes on the shared `/api` Fetch channel.
 * @param {object} ctx - host context or test stub
 * @param {{ home?: string, catalog?: () => Promise<object[]>, allowedRoutes?: (settings: object) => object[] | null }} [deps]
 * @returns {Promise<void>[]} registration disposers (already fiber-scoped in a real Context)
 */
export function registerCouncilRoutes(ctx, deps = {}) {
  const connection = service(ctx, 'connection')
  const fetchRegistry = connection?.fetch
  if (fetchRegistry === undefined || typeof fetchRegistry.register !== 'function') return []
  const disposers = []
  for (const route of ROUTES) {
    const disposer = fetchRegistry.register({
      path: route.path,
      methods: route.methods,
      requestBody: 'buffered',
      fetch: request => handleApiRequest(request, deps),
    })
    if (disposer !== undefined) disposers.push(disposer)
  }
  return disposers
}

/** Exposed for the run list payload tests. */
export { summarizeRun }
