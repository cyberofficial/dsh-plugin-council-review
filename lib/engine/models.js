/**
 * Pure model-route helpers for Council Review (no Cordis context, no network).
 *
 * Catalog shape accepted from the host:
 *   catalog = [{ provider, name?, models: [{ model, name?, reasoningEfforts: ['off', ...] }] }]
 *
 * Route shape: { provider, model, reasoningEffort? }
 *   `reasoning_effort` (snake_case, the tool-call spelling) is accepted as a tolerant alias.
 */

/** Roles that receive a model route in a run. */
export const ROLES = Object.freeze(['lead', 'reviewer', 'security', 'compiler', 'worker'])

/** Error codes returned by validateSelection()/resolveRunModels(). */
export const MODEL_ERROR_CODES = Object.freeze({
  BAD_SELECTION: 'BAD_SELECTION',
  MISSING_PROVIDER_MODEL: 'MISSING_PROVIDER_MODEL',
  UNKNOWN_PROVIDER: 'UNKNOWN_PROVIDER',
  UNKNOWN_MODEL: 'UNKNOWN_MODEL',
  UNKNOWN_EFFORT: 'UNKNOWN_EFFORT',
  UNAUTHORIZED_ROUTE: 'UNAUTHORIZED_ROUTE',
})

/** @param {unknown} value @returns {string} trimmed string or '' */
function readString(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** @param {unknown} value @returns {boolean} */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Read an effort field from either camelCase or snake_case spellings. */
function readEffortField(route) {
  if (!isPlainObject(route)) return undefined
  if (route.reasoningEffort !== undefined) return route.reasoningEffort
  if (route.reasoning_effort !== undefined) return route.reasoning_effort
  return undefined
}

/**
 * Stable identity for one provider/model pair.
 * @param {{ provider?: unknown, model?: unknown }} route
 * @returns {string} `${provider}/${model}`
 */
export function routeKey(route) {
  const normalized = normalizeRoute(route)
  return `${normalized.provider}/${normalized.model}`
}

/**
 * Trim and validate a route. Throws TypeError on anything malformed.
 * @param {{ provider?: unknown, model?: unknown, reasoningEffort?: unknown }} route
 * @returns {{ provider: string, model: string, reasoningEffort?: string }}
 */
export function normalizeRoute(route) {
  if (!isPlainObject(route)) {
    throw new TypeError('model route must be an object with provider and model')
  }
  const provider = readString(route.provider)
  const model = readString(route.model)
  if (!provider) throw new TypeError('model route provider must be a non-empty string')
  if (!model) throw new TypeError('model route model must be a non-empty string')
  const rawEffort = readEffortField(route)
  const normalized = { provider, model }
  if (rawEffort !== undefined && rawEffort !== null) {
    if (typeof rawEffort !== 'string') {
      throw new TypeError('model route reasoningEffort must be a string when supplied')
    }
    const reasoningEffort = rawEffort.trim()
    if (!reasoningEffort) {
      throw new TypeError('model route reasoningEffort must be a non-empty string when supplied')
    }
    normalized.reasoningEffort = reasoningEffort
  }
  return normalized
}

/**
 * Exact model metadata from the catalog.
 * @param {readonly object[] | undefined} catalog
 * @param {{ provider?: unknown, model?: unknown }} route
 * @returns {{ provider: string, model: string, reasoningEfforts: string[] } | undefined}
 */
export function findCatalogModel(catalog, route) {
  if (!Array.isArray(catalog) || !isPlainObject(route)) return undefined
  const provider = readString(route.provider)
  const model = readString(route.model)
  if (!provider || !model) return undefined
  const providerEntry = catalog.find(entry => isPlainObject(entry) && readString(entry.provider) === provider)
  if (!isPlainObject(providerEntry) || !Array.isArray(providerEntry.models)) return undefined
  const modelEntry = providerEntry.models.find(entry => isPlainObject(entry) && readString(entry.model) === model)
  if (!isPlainObject(modelEntry)) return undefined
  const reasoningEfforts = Array.isArray(modelEntry.reasoningEfforts)
    ? modelEntry.reasoningEfforts.filter(value => readString(value) !== '').map(value => readString(value))
    : []
  return { provider, model, reasoningEfforts }
}

/**
 * Reasoning effort ids advertised for a route; [] when the route is unknown.
 * @param {readonly object[] | undefined} catalog
 * @param {{ provider?: unknown, model?: unknown }} route
 * @returns {string[]}
 */
export function reasoningEffortsFor(catalog, route) {
  const found = findCatalogModel(catalog, route)
  return found === undefined ? [] : found.reasoningEfforts.slice()
}

/**
 * Snapshot the calling session's active route at run start.
 * @param {{ provider?: unknown, model?: unknown, reasoningEffort?: unknown } | undefined} parentOptions
 * @returns {{ provider: string, model: string, reasoningEffort?: string }}
 */
export function captureInheritedRoute(parentOptions) {
  if (!isPlainObject(parentOptions)) {
    throw new TypeError('captureInheritedRoute requires the calling session options')
  }
  const provider = readString(parentOptions.provider)
  const model = readString(parentOptions.model)
  if (!provider || !model) {
    throw new TypeError('calling session has no active provider/model route; a council run needs one')
  }
  const rawEffort = readEffortField(parentOptions)
  const route = { provider, model }
  if (rawEffort !== undefined && rawEffort !== null) {
    if (typeof rawEffort !== 'string') {
      throw new TypeError('calling session reasoningEffort must be a string')
    }
    const reasoningEffort = rawEffort.trim()
    if (reasoningEffort) route.reasoningEffort = reasoningEffort
  }
  return route
}

/**
 * Validate one explicit explicit selection against catalog presence and route authorization.
 * Unknown provider/model/effort and catalog-present-but-unauthorized are distinct codes.
 * @param {{ selection?: unknown, catalog?: readonly object[], allowedRoutes?: readonly object[] | undefined, inherited?: object }} input
 * @returns {{ ok: true, route: object } | { ok: false, code: string, message: string }}
 */
export function validateSelection({ selection, catalog, allowedRoutes, inherited } = {}) {
  const fail = (code, message) => ({ ok: false, code, message })
  if (!isPlainObject(selection)) {
    return fail('BAD_SELECTION', 'model selection must be an object with provider and model')
  }
  const rawProvider = selection.provider
  const rawModel = selection.model
  const rawEffort = readEffortField(selection)
  const hasProvider = rawProvider !== undefined && rawProvider !== null
  const hasModel = rawModel !== undefined && rawModel !== null
  const hasEffort = rawEffort !== undefined && rawEffort !== null
  if (!hasProvider && !hasModel) {
    return hasEffort
      ? fail('MISSING_PROVIDER_MODEL', 'reasoningEffort requires both provider and model; supply both or omit all three fields')
      : fail('BAD_SELECTION', 'model selection must name a provider and model')
  }
  if (!hasProvider || !hasModel) {
    return fail('MISSING_PROVIDER_MODEL', 'child LLM provider and model must be supplied together')
  }
  const provider = readString(rawProvider)
  const model = readString(rawModel)
  if (!provider) return fail('BAD_SELECTION', 'model selection provider must be a non-empty string')
  if (!model) return fail('BAD_SELECTION', 'model selection model must be a non-empty string')
  let reasoningEffort
  if (hasEffort) {
    if (typeof rawEffort !== 'string' || !rawEffort.trim()) {
      return fail('BAD_SELECTION', 'model selection reasoningEffort must be a non-empty string when supplied')
    }
    reasoningEffort = rawEffort.trim()
  }
  const providerInfo = Array.isArray(catalog)
    ? catalog.find(entry => isPlainObject(entry) && readString(entry.provider) === provider)
    : undefined
  if (providerInfo === undefined) {
    const available = Array.isArray(catalog)
      ? catalog.map(entry => readString(entry?.provider)).filter(Boolean).join(', ') || '(none)'
      : '(none)'
    return fail('UNKNOWN_PROVIDER', `LLM provider "${provider}" is not registered; available providers: ${available}`)
  }
  const modelInfo = Array.isArray(providerInfo.models)
    ? providerInfo.models.find(entry => isPlainObject(entry) && readString(entry.model) === model)
    : undefined
  if (modelInfo === undefined) {
    const available = Array.isArray(providerInfo.models)
      ? providerInfo.models.map(entry => readString(entry?.model)).filter(Boolean).join(', ') || '(none)'
      : '(none)'
    return fail('UNKNOWN_MODEL', `provider "${provider}" does not offer model "${model}"; available models: ${available}`)
  }
  if (reasoningEffort !== undefined) {
    const efforts = reasoningEffortsFor(catalog, { provider, model })
    // Empty metadata means "this catalog could not discover the route's
    // efforts" (DSH lists no reasoning metadata on listModels): accept the value
    // and let the provider arbitrate, instead of calling every effort invalid.
    if (efforts.length > 0 && !efforts.includes(reasoningEffort)) {
      return fail('UNKNOWN_EFFORT', `model "${provider}/${model}" does not support reasoning effort "${reasoningEffort}"; available efforts: ${efforts.join(', ')}`)
    }
  }
  const inheritedProvider = isPlainObject(inherited) ? readString(inherited.provider) : ''
  const inheritedModel = isPlainObject(inherited) ? readString(inherited.model) : ''
  const isInherited = inheritedProvider !== '' && inheritedModel !== ''
    && inheritedProvider === provider && inheritedModel === model
  let authorized = isInherited
  if (!authorized) {
    if (allowedRoutes === undefined) {
      authorized = false
    } else if (Array.isArray(allowedRoutes)) {
      authorized = allowedRoutes.some(route => isPlainObject(route)
        && readString(route.provider) === provider
        && readString(route.model) === model)
    }
  }
  if (!authorized) {
    const hint = allowedRoutes === undefined
      ? '; without a recorded model-selection policy, explicit selection is limited to the calling session route'
      : '; it is not in the authorized route list for this session'
    return fail('UNAUTHORIZED_ROUTE', `LLM route "${provider}/${model}" is not allowed for this Session${hint}`)
  }
  const route = { provider, model }
  if (reasoningEffort !== undefined) route.reasoningEffort = reasoningEffort
  return { ok: true, route }
}

/** Deep-freeze a captured route so a later parent change cannot mutate the run. */
function freezeRoute(route) {
  return Object.freeze({ ...route })
}

/** Pick a usable explicit selection from one override layer. */
function pickSelection(layer, role) {
  if (!isPlainObject(layer)) return undefined
  const value = layer[role]
  if (value === undefined || value === null) return undefined
  return value
}

/**
 * Resolve every role route for one run. Overrides win over settings; absent/null falls
 * back to the inherited route. The returned map is a frozen snapshot.
 * @param {{ inherited?: object, overrides?: object, settingsRoleModels?: object,
 *           catalog?: readonly object[], allowedRoutes?: readonly object[] | undefined }} input
 * @returns {{ ok: true, roles: Readonly<Record<string, object>> } | { ok: false, errors: object[] }}
 */
export function resolveRunModels({ inherited, overrides, settingsRoleModels, catalog, allowedRoutes } = {}) {
  const roles = {}
  const errors = []
  const inheritedRoute = isPlainObject(inherited) ? inherited : undefined
  for (const role of ROLES) {
    const selection = pickSelection(overrides, role) ?? pickSelection(settingsRoleModels, role)
    if (selection === undefined) {
      if (inheritedRoute === undefined || !readString(inheritedRoute.provider) || !readString(inheritedRoute.model)) {
        errors.push({
          role,
          code: 'BAD_SELECTION',
          message: `role "${role}" has no model override and the calling session route is unavailable`,
        })
        continue
      }
      const route = { provider: readString(inheritedRoute.provider), model: readString(inheritedRoute.model) }
      const inheritedEffort = readString(readEffortField(inheritedRoute))
      if (inheritedEffort) route.reasoningEffort = inheritedEffort
      roles[role] = freezeRoute(route)
      continue
    }
    const result = validateSelection({ selection, catalog, allowedRoutes, inherited: inheritedRoute })
    if (!result.ok) {
      errors.push({ role, code: result.code, message: result.message })
      continue
    }
    roles[role] = freezeRoute(result.route)
  }
  if (errors.length > 0) return { ok: false, errors }
  return { ok: true, roles: Object.freeze(roles) }
}

/**
 * Validate every per-agent model override, keeping the existing selection rules.
 * Agents whose model is null/undefined are omitted: they inherit the reviewer route.
 * @param {{ agents?: object[], catalog?: readonly object[], allowedRoutes?: readonly object[] | undefined, inherited?: object }} input
 * @returns {{ ok: true, routes: Readonly<Record<string, object>> }
 *          | { ok: false, errors: Array<{ agentId: string, code: string, message: string }> }}
 */
export function resolveAgentModels({ agents, catalog, allowedRoutes, inherited } = {}) {
  const routes = {}
  const errors = []
  const list = Array.isArray(agents) ? agents : []
  list.forEach((agent, index) => {
    if (!isPlainObject(agent)) return
    const selection = agent.model
    if (selection === undefined || selection === null) return
    const agentId = readString(agent.agentId) || readString(agent.id) || `agent-${index + 1}`
    const result = validateSelection({ selection, catalog, allowedRoutes, inherited })
    if (!result.ok) {
      errors.push({ agentId, code: result.code, message: result.message })
      return
    }
    routes[agentId] = freezeRoute(result.route)
  })
  if (errors.length > 0) return { ok: false, errors }
  return { ok: true, routes: Object.freeze(routes) }
}

/**
 * Human-readable route label for reports and errors.
 * @param {{ provider?: unknown, model?: unknown, reasoningEffort?: unknown } | undefined} route
 * @returns {string} "provider/model (effort)" or "provider/model"
 */
export function describeRoute(route) {
  if (!isPlainObject(route)) return 'unknown'
  const provider = readString(route.provider)
  const model = readString(route.model)
  if (!provider || !model) return 'unknown'
  const effort = readString(readEffortField(route))
  return effort ? `${provider}/${model} (${effort})` : `${provider}/${model}`
}

/**
 * Deliberately unused: council seats are assigned by planCouncil() and never rotate.
 * Kept as a named export so the frozen contract's symbol list is complete.
 * @deprecated Seats are assigned by lib/engine/council.js#planCouncil.
 */
export function rotateReviewerSeats() {
  throw new Error('rotateReviewerSeats is not used: council seats are assigned by council.js#planCouncil and never rotate')
}
