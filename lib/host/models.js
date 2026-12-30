/**
 * Host-side model resolution adapter (§6 of docs/CONTRACTS.md).
 *
 * Bridges DSH services into the pure engine:
 * - `ctx.llm.listProviders()` / `ctx.llm.listModels()` → the flat catalog shape
 *   `[{ provider, name, models: [{ model, name, reasoningEfforts }] }]`
 * - the Host's live model-selection setting
 *   (`ctx.subagentModelSelection.allowedRoutes()`) plus the configured
 *   allowlist → `allowedRoutes`
 * - the calling agent's active route → `inherited`, captured exactly once at
 *   run start so a parent model change mid-run cannot alter the run models.
 *
 * Nothing here activates a child; the orchestrator does that with the frozen
 * route map this module returns.
 */

import {
  ROLES, captureInheritedRoute, describeRoute, resolveRunModels as resolveEngineRunModels,
} from '../engine/models.js'

/** @param {unknown} value @returns {boolean} */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** @param {unknown} value @returns {string} */
function readString(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * Resolve one host service, tolerating both a real Context and a plain stub.
 * @param {object} ctx - Cordis context or test stub
 * @param {string} name - service name
 * @returns {any} the service, or undefined
 */
export function service(ctx, name) {
  if (ctx === null || typeof ctx !== 'object') return undefined
  if (typeof ctx.get === 'function') {
    try {
      const found = ctx.get(name)
      if (found !== undefined) return found
    } catch {
      // Optional services are probed through ctx.get; absence is not an error.
    }
  }
  try {
    return ctx[name]
  } catch {
    // Cordis throws on a service property access without a matching `inject`;
    // an optional service that is absent simply reads as undefined.
    return undefined
  }
}

/**
 * Calling session id for reporting and seat addresses.
 * @param {any} agent - calling agent
 * @returns {string} session id, or an explicit unknown marker
 */
export function sessionIdOf(agent) {
  const id = agent?.session?.id
  return typeof id === 'string' && id !== '' ? id : 'unknown-session'
}

/**
 * The calling agent's active route at run start. The latest request header
 * owns provider/model/effort; creation options are the fallback.
 * @param {any} agent - calling agent
 * @returns {Record<string, unknown>} plain parent options object
 */
export function parentOptions(agent) {
  const created = isPlainObject(agent?.options) ? agent.options : {}
  let header
  try {
    const requestHeader = agent?.session?.requestHeader
    header = typeof requestHeader === 'function' ? requestHeader.call(agent.session) : undefined
  } catch {
    header = undefined
  }
  const config = isPlainObject(header) && isPlainObject(header.config) ? header.config : undefined
  if (config === undefined) return { ...created }
  const { provider: _createdProvider, model: _createdModel, reasoningEffort: _createdEffort, ...rest } = created
  return {
    ...rest,
    provider: config.provider,
    model: config.model,
    ...config.reasoningEffort === undefined ? {} : { reasoningEffort: config.reasoningEffort },
  }
}

/**
 * Capture the calling session's inherited route.
 * @param {any} agent - calling agent
 * @returns {Record<string, unknown>} frozen route snapshot
 * @throws {TypeError} when the calling session has no active route
 */
export function captureInherited(agent) {
  return Object.freeze(captureInheritedRoute(parentOptions(agent)))
}

/**
 * Build the catalog from the live LLM service.
 * @param {object} ctx - host context or stub
 * @param {AbortSignal} [signal] - cancellation signal
 * @returns {Promise<object[]>} catalog entries
 */
/** Short-lived catalog cache: resolving per-model effort metadata is chatty. */
const CATALOG_CACHE_TTL_MS = 60_000
const catalogCache = { at: 0, key: '', value: null }

/**
 * Build the model catalog the engine validates against.
 *
 * `llm.listModels()` carries identity/name only (DSH's `LlmModelInfo` has no
 * reasoning metadata); selectable reasoning efforts live on the exact-route
 * `resolveModelInfo()` result. Reading only the list made every explicit effort
 * look unsupported ("available efforts: (model default only)"), so each model's
 * effort list is resolved here, with a short cache to keep `/config` cheap.
 *
 * @param {object} ctx - host context
 * @param {AbortSignal} [signal] - cancellation
 * @returns {Promise<Array<{ provider: string, name: string, models: Array<{ model: string, name: string, reasoningEfforts: string[] }> }>>} catalog
 */
export async function buildCatalog(ctx, signal) {
  const llm = service(ctx, 'llm')
  if (llm === undefined || typeof llm.listProviders !== 'function') return []
  signal?.throwIfAborted?.()
  const providers = llm.listProviders()
  const cacheKey = providers.map(provider => readString(provider?.id)).join('|')
  if (catalogCache.value !== null && catalogCache.key === cacheKey && Date.now() - catalogCache.at < CATALOG_CACHE_TTL_MS) {
    return catalogCache.value
  }
  const catalog = []
  for (const provider of providers) {
    const providerId = readString(provider?.id)
    if (!providerId) continue
    /** @type {any[]} */
    let models = []
    try {
      const listed = typeof llm.listModels === 'function' ? await llm.listModels(providerId) : []
      models = Array.isArray(listed) ? listed : []
    } catch {
      models = []
    }
    const entries = []
    for (const model of models) {
      signal?.throwIfAborted?.()
      const modelId = readString(model?.id)
      if (!modelId) continue
      let efforts = Array.isArray(model?.reasoning?.efforts)
        ? model.reasoning.efforts.map(effort => readString(effort?.id)).filter(Boolean)
        : []
      if (efforts.length === 0 && typeof llm.resolveModelInfo === 'function') {
        try {
          const resolved = await llm.resolveModelInfo(providerId, modelId, signal)
          if (Array.isArray(resolved?.reasoning?.efforts)) {
            efforts = resolved.reasoning.efforts.map(effort => readString(effort?.id)).filter(Boolean)
          }
        } catch {
          // An unresolved model keeps an empty effort list: the engine then treats
          // its efforts as unknown and lets the provider arbitrate the request.
        }
      }
      entries.push({
        model: modelId,
        name: typeof model.name === 'string' ? model.name : modelId,
        reasoningEfforts: efforts,
      })
    }
    catalog.push({
      provider: providerId,
      name: typeof provider.name === 'string' ? provider.name : providerId,
      models: entries,
    })
  }
  catalogCache.at = Date.now()
  catalogCache.key = cacheKey
  catalogCache.value = catalog
  return catalog
}

/** Drop the catalog cache (tests and an explicit reload). */
export function clearCatalogCache() {
  catalogCache.at = 0
  catalogCache.key = ''
  catalogCache.value = null
}

/**
 * Default reasoning effort advertised for one route, when the catalog knows it.
 * @param {object[]} catalog - catalog entries
 * @param {{ provider: string, model: string }} route - route
 * @returns {string | undefined} advertised effort id
 */
export function defaultEffortFor(catalog, route) {
  for (const provider of catalog) {
    if (provider.provider !== route.provider) continue
    const model = provider.models.find(candidate => candidate.model === route.model)
    if (model !== undefined && model.reasoningEfforts.length > 0) return model.reasoningEfforts[0]
    return undefined
  }
  return undefined
}

/**
 * Read the Host's live authorized child routes for explicit model selection.
 *
 * DSH >= 0.2.2-rc.3 owns this in the optional `subagentModelSelection` service
 * rather than a per-session projection. The service is optional: when it is not
 * mounted, or model selection is disabled (`allowedRoutes()` returns undefined),
 * this returns null and the engine falls back to the inherited route plus
 * admin-configured allowlists.
 *
 * An enabled but invalid setting makes `allowedRoutes()` throw
 * (`INVALID_MODEL_SELECTION_SETTINGS`); that error is intentionally not caught so
 * run start fails before any child activation.
 * @param {object} ctx - host context or stub
 * @param {any} [_agent] - calling agent (unused; the Host setting is global)
 * @returns {object[] | null} `[{ provider, model }]`, null when selection is unavailable/disabled
 */
export function readSessionAllowedRoutes(ctx, _agent) {
  const selection = service(ctx, 'subagentModelSelection')
  if (selection === undefined || typeof selection.allowedRoutes !== 'function') return null
  const routes = selection.allowedRoutes()
  if (routes === undefined || routes === null) return null
  if (!Array.isArray(routes)) return null
  const normalized = routes
    .map(route => ({ provider: readString(route?.provider), model: readString(route?.model) }))
    .filter(route => route.provider !== '' && route.model !== '')
  return normalized.length > 0 ? normalized : null
}

/**
 * Effective allowed-route list for engine validation.
 * - the Host model-selection route list (`subagentModelSelection.allowedRoutes()`) wins as the base;
 * - configured `extraAllowedRoutes` and explicit `roleModels` routes are always
 *   authorized (they are admin configuration, not model-selected);
 * - no policy and no configured routes → `undefined` (inherited route only).
 * @param {{ policyRoutes?: object[] | null, settings?: object }} input
 * @returns {object[] | undefined} allowed routes, or undefined
 */
export function effectiveAllowedRoutes({ policyRoutes = null, settings = {} } = {}) {
  const configured = []
  if (Array.isArray(settings.extraAllowedRoutes)) {
    for (const route of settings.extraAllowedRoutes) {
      if (isPlainObject(route) && readString(route.provider) && readString(route.model)) {
        configured.push({ provider: readString(route.provider), model: readString(route.model) })
      }
    }
  }
  const roleModels = isPlainObject(settings.roleModels) ? settings.roleModels : {}
  for (const role of ROLES) {
    const route = roleModels[role]
    if (isPlainObject(route) && readString(route.provider) && readString(route.model)) {
      configured.push({ provider: readString(route.provider), model: readString(route.model) })
    }
  }
  // A custom seat agent's own model is admin configuration exactly like a role
  // override: choosing it in Settings must authorize the route, or every run
  // using that agent would die with UNAUTHORIZED_ROUTE.
  const agents = isPlainObject(settings.agents) ? settings.agents : {}
  for (const agent of Array.isArray(agents.custom) ? agents.custom : []) {
    if (!isPlainObject(agent) || agent.enabled === false) continue
    const route = agent.model
    if (isPlainObject(route) && readString(route.provider) && readString(route.model)) {
      configured.push({ provider: readString(route.provider), model: readString(route.model) })
    }
  }
  if (policyRoutes === null || policyRoutes === undefined) {
    return configured.length > 0 ? configured : undefined
  }
  const merged = []
  const seen = new Set()
  for (const route of [...policyRoutes, ...configured]) {
    const key = `${route.provider}/${route.model}`
    if (seen.has(key)) continue
    seen.add(key)
    merged.push({ provider: route.provider, model: route.model })
  }
  return merged
}

/**
 * Resolve and freeze every role route exactly once, at run start.
 * @param {{ ctx: object, agent: any, args?: object, settings?: object }} input
 * @returns {Promise<
 *   { ok: true, inherited: object, models: Record<string, object>, catalog: object[], allowedRoutes: object[] | null, perRoleOverrides: Record<string, object> } |
 *   { ok: false, errors: { role: string, code: string, message: string }[], catalog: object[], allowedRoutes: object[] | null }>}
 */
export async function resolveRunModels({ ctx, agent, args = {}, settings = {} } = {}) {
  const catalog = await buildCatalog(ctx)
  const inherited = captureInherited(agent)
  const policyRoutes = readSessionAllowedRoutes(ctx, agent)
  const allowedRoutes = effectiveAllowedRoutes({ policyRoutes, settings })
  const overrides = isPlainObject(args?.models) ? args.models : {}
  const result = resolveEngineRunModels({
    inherited,
    overrides,
    settingsRoleModels: isPlainObject(settings.roleModels) ? settings.roleModels : {},
    catalog,
    allowedRoutes,
  })
  if (!result.ok) return { ok: false, errors: result.errors, catalog, allowedRoutes: allowedRoutes ?? null }
  const perRoleOverrides = {}
  for (const role of ROLES) {
    const override = isPlainObject(overrides[role]) ? overrides[role] : isPlainObject(settings.roleModels?.[role]) ? settings.roleModels[role] : undefined
    if (override !== undefined) perRoleOverrides[role] = { ...result.roles[role] }
  }
  return {
    ok: true,
    inherited,
    models: result.roles,
    catalog,
    allowedRoutes: allowedRoutes ?? null,
    perRoleOverrides,
  }
}

/**
 * Render one model-resolution failure as a clear, role/provider/model naming error.
 * @param {{ role: string, code: string, message: string }[]} errors - engine errors
 * @returns {string} error text
 */
export function describeModelErrors(errors) {
  return errors
    .map(error => `role "${error.role}" is not usable [${error.code}]: ${error.message}`)
    .join('; ')
}

/**
 * Detached RunDetail `models` section (§7): per-role route objects plus the
 * inherited marker, the explicit per-role override map and the per-agent seat
 * routes (custom agents with their own model).
 * @param {{ models: Record<string, object>, perRoleOverrides?: Record<string, object>,
 *           inheritedRoute?: object, agentRoutes?: Record<string, object> }} input
 * @returns {Record<string, unknown>} models payload
 */
export function modelsPayload({ models, perRoleOverrides = {}, inheritedRoute, agentRoutes = {} } = {}) {
  const payload = {}
  let allInherited = true
  for (const role of ROLES) {
    const route = models?.[role]
    payload[role] = isPlainObject(route)
      ? {
        provider: route.provider,
        model: route.model,
        ...route.reasoningEffort === undefined ? {} : { reasoningEffort: route.reasoningEffort },
        display: describeRoute(route),
        inherited: perRoleOverrides?.[role] === undefined,
      }
      : { provider: '', model: '', display: 'unresolved', inherited: false }
    if (perRoleOverrides?.[role] !== undefined) allInherited = false
  }
  /** @type {Record<string, object>} */
  const agents = {}
  for (const [agentId, route] of Object.entries(isPlainObject(agentRoutes) ? agentRoutes : {})) {
    if (!isPlainObject(route)) continue
    agents[agentId] = {
      provider: route.provider,
      model: route.model,
      ...route.reasoningEffort === undefined ? {} : { reasoningEffort: route.reasoningEffort },
      display: describeRoute(route),
      // An agent route is an explicit admin selection, never an inherited default.
      inherited: false,
    }
  }
  payload.agents = agents
  payload.inherited = allInherited
  payload.perRoleOverrides = { ...perRoleOverrides }
  if (isPlainObject(inheritedRoute)) payload.inheritedRoute = { ...inheritedRoute }
  return payload
}

/**
 * Compact agentOptions for one role activation.
 * @param {object} route - resolved route
 * @returns {{ provider: string, model: string, reasoningEffort?: string }} agent options
 */
export function agentOptionsFor(route) {
  if (!isPlainObject(route)) throw new TypeError('a resolved role route is required for an activation')
  return {
    provider: route.provider,
    model: route.model,
    ...route.reasoningEffort === undefined ? {} : { reasoningEffort: route.reasoningEffort },
  }
}
