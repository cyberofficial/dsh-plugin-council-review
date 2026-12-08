/**
 * Pure council engine for Council Review: seat planning, vote locking, tallies, progress.
 * No Cordis context, no network, no model calls.
 *
 * Fixed product rule (not a setting):
 *   approved  <=>  approvedWeight * 4 > totalWeight * 3
 * The denominator is ALWAYS the sum of every seat's assigned weight.
 */

/** Weight of every regular seat. */
export const REGULAR_WEIGHT = 1

/** Product default weight of the single security seat (double weight). */
export const SECURITY_WEIGHT_KEY = 2

/** Threshold that is NOT enough: exactly 75% never approves. */
export const APPROVAL_THRESHOLD = 0.75

/** Seat brief areas; the lead may pick from these or supply its own focus string. */
export const REVIEW_AREAS = Object.freeze([
  'correctness',
  'security',
  'compatibility',
  'tests',
  'maintenance',
  'performance',
  'api-design',
  'data-handling',
])

/** Area hints used by seat briefs. */
const AREA_HINTS = Object.freeze({
  correctness: 'logic errors, edge cases, incorrect results, broken invariants',
  security: 'data-handling, secrets, authorization, injection, dependency risk',
  compatibility: 'API/behaviour compatibility, callers, config, migrations, version skew',
  tests: 'coverage gaps, flaky or missing tests, unreachable assertions',
  maintenance: 'readability, dead code, duplication, hidden coupling, future change cost',
  performance: 'hot paths, needless work, memory growth, unbounded loops',
  'api-design': 'signatures, naming, error contracts, defaults, ergonomics',
  'data-handling': 'data shapes, serialization, validation, privacy, retention',
})

const SECURITY_AREA = 'security'

/**
 * Seat agents shipped with the plugin, exposed as a catalogue for the host settings UI.
 * Security is NOT an agent: it is the one fixed privileged seat planned separately.
 * `brief` is the raw per-area hint; planCouncil wraps it into the seat brief.
 */
export const DEFAULT_AGENTS = Object.freeze([
  Object.freeze({ id: 'correctness', name: 'Correctness', brief: AREA_HINTS.correctness }),
  Object.freeze({ id: 'compatibility', name: 'Compatibility', brief: AREA_HINTS.compatibility }),
  Object.freeze({ id: 'tests', name: 'Tests', brief: AREA_HINTS.tests }),
  Object.freeze({ id: 'maintenance', name: 'Maintenance', brief: AREA_HINTS.maintenance }),
  Object.freeze({ id: 'performance', name: 'Performance', brief: AREA_HINTS.performance }),
  Object.freeze({ id: 'api-design', name: 'Api Design', brief: AREA_HINTS['api-design'] }),
  Object.freeze({ id: 'data-handling', name: 'Data Handling', brief: AREA_HINTS['data-handling'] }),
])

/** Ids of the shipped default agents (unknown ids are custom agents). */
const DEFAULT_AGENT_IDS = new Set(DEFAULT_AGENTS.map(agent => agent.id))

/** @param {unknown} value @returns {string} */
function readString(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** @param {unknown} value @returns {boolean} */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** @param {unknown} value @returns {string} */
function seatIdOf(seat) {
  if (!isPlainObject(seat)) return ''
  return readString(seat.id) || readString(seat.seatId)
}

/** Normalize the caller's seat areas into a non-security pool. */
function resolveAreaPool(areas) {
  let pool = []
  if (Array.isArray(areas)) {
    pool = areas.map(readString).filter(Boolean)
  } else if (typeof areas === 'string') {
    pool = areas.split(',').map(readString).filter(Boolean)
  }
  const withoutSecurity = pool.filter(area => area.toLowerCase() !== SECURITY_AREA)
  const usable = withoutSecurity.length > 0 ? withoutSecurity : REVIEW_AREAS.filter(area => area !== SECURITY_AREA)
  return [...new Set(usable)]
}

/** Seat brief text for one area (or agent name), with an optional hint override. */
function briefFor(area, hint) {
  const detail = readString(hint) || AREA_HINTS[area] || `risks specific to ${area}`
  return `Review this revision for ${area}: ${detail}. Report concrete, evidence-backed findings only.`
}

/** Per-agent model selection: null means "inherit the reviewer route". */
function modelOf(value) {
  return value === undefined || value === null ? null : value
}

/** A caller entry is enabled unless it is the raw boolean false or says enabled: false. */
function isEnabledEntry(value) {
  if (typeof value === 'boolean') return value
  return !isPlainObject(value) || value.enabled !== false
}

/** Normalize one agent entry into { agentId, name, brief, model }. */
function agentEntry(value) {
  if (typeof value === 'string') {
    const agentId = readString(value)
    return agentId === '' ? undefined : { agentId, name: '', brief: '', model: null }
  }
  if (!isPlainObject(value)) return undefined
  const agentId = readString(value.agentId) || readString(value.id)
  if (agentId === '') return undefined
  return {
    agentId,
    name: readString(value.name),
    brief: readString(value.brief),
    model: modelOf(value.model),
  }
}

/** Configured default-agent entries (object keyed by id, or array) keyed by agent id. */
function defaultEntriesOf(defaults) {
  const byId = new Map()
  if (isPlainObject(defaults)) {
    for (const [key, value] of Object.entries(defaults)) {
      const id = readString(key)
      if (id !== '') byId.set(id, value)
    }
    return byId
  }
  if (Array.isArray(defaults)) {
    for (const value of defaults) {
      const id = isPlainObject(value) ? readString(value.id) || readString(value.agentId) : readString(value)
      if (id !== '') byId.set(id, value)
    }
  }
  return byId
}

/**
 * Ordered, enabled seat-agent roster: enabled CUSTOM agents first (list order),
 * then enabled DEFAULT agents in REVIEW_AREAS order. Unknown default keys are ignored.
 * @param {{ defaults?: object | object[], custom?: object[] }} input
 * @returns {Array<{ agentId: string, name: string, brief: string, model: object | null }>}
 */
export function resolveAgentRoster({ defaults, custom } = {}) {
  const roster = []
  const seen = new Set()
  for (const value of Array.isArray(custom) ? custom : []) {
    if (!isEnabledEntry(value)) continue
    const entry = agentEntry(value)
    if (entry === undefined || seen.has(entry.agentId)) continue
    seen.add(entry.agentId)
    const displayName = entry.name || entry.agentId
    roster.push({
      agentId: entry.agentId,
      name: displayName,
      brief: entry.brief || briefFor(displayName),
      model: entry.model,
    })
  }
  const configured = defaultEntriesOf(defaults)
  for (const agent of DEFAULT_AGENTS) {
    if (seen.has(agent.id)) continue
    const configuredValue = configured.get(agent.id)
    if (configuredValue !== undefined && !isEnabledEntry(configuredValue)) continue
    const override = isPlainObject(configuredValue) ? configuredValue : {}
    roster.push({
      agentId: agent.id,
      name: readString(override.name) || agent.name,
      brief: readString(override.brief) || agent.brief,
      model: modelOf(override.model),
    })
    seen.add(agent.id)
  }
  return roster
}

/** Regular seat for one legacy area string; labels stay exactly as they were before agents. */
function areaSeat(area, index) {
  return {
    id: `seat-${index}`,
    index,
    role: area,
    area,
    name: area,
    agentId: area,
    weight: REGULAR_WEIGHT,
    kind: 'regular',
    brief: briefFor(area),
  }
}

/** Regular seat for one roster agent; default agents keep the bare area key as their name. */
function agentSeat(agent, index) {
  const agentId = agent.agentId
  const isDefault = DEFAULT_AGENT_IDS.has(agentId)
  const name = isDefault ? agentId : agent.name || agentId
  const hint = readString(agent.brief)
  const brief = hint === '' ? briefFor(name) : isDefault ? briefFor(name, hint) : hint
  return {
    id: `seat-${index}`,
    index,
    role: name,
    area: name,
    name,
    agentId,
    weight: REGULAR_WEIGHT,
    kind: 'regular',
    brief,
  }
}

/**
 * Seat pool for the regular seats: the enabled agent roster when `agents` is supplied,
 * otherwise the legacy area pool. `selectedAgentIds` validates every id against the roster.
 * @returns {Array<object> | null} null for the legacy area path
 */
function resolveAgentPool({ agents, selectedAgentIds }) {
  if (agents === undefined || agents === null) {
    if (Array.isArray(selectedAgentIds) && selectedAgentIds.length > 0) {
      throw new RangeError('E_NO_AGENTS: selectedAgentIds requires an enabled seat-agent roster')
    }
    return null
  }
  const roster = []
  for (const value of Array.isArray(agents) ? agents : []) {
    const entry = agentEntry(value)
    if (entry !== undefined) roster.push(entry)
  }
  if (roster.length === 0) {
    throw new RangeError('E_NO_AGENTS: the enabled seat-agent roster is empty; enable at least one agent')
  }
  if (selectedAgentIds === undefined || selectedAgentIds === null) return roster
  const requestedIds = Array.isArray(selectedAgentIds) ? selectedAgentIds.map(readString).filter(Boolean) : []
  if (requestedIds.length === 0) {
    throw new RangeError('E_NO_AGENTS: selectedAgentIds selected no agents; enable at least one agent')
  }
  const byId = new Map(roster.map(entry => [entry.agentId, entry]))
  const enabledIds = roster.map(entry => entry.agentId).join(', ')
  return requestedIds.map(agentId => {
    const found = byId.get(agentId)
    if (found === undefined) {
      throw new RangeError(`E_UNKNOWN_AGENT: agent "${agentId}" is not in the enabled roster (enabled: ${enabledIds})`)
    }
    return found
  })
}

/** Resolve the effective odd seat count, preserving the contract invariants. */
function resolveSize({ size, minSeats, maxSeats }) {
  const requested = size === undefined || size === null || size === 0 ? minSeats : size
  if (typeof requested !== 'number' || !Number.isInteger(requested)) {
    throw new RangeError(`E_COUNCIL_SIZE: council size must be an integer (got ${String(size)})`)
  }
  if (requested < minSeats || requested > maxSeats) {
    throw new RangeError(`E_COUNCIL_SIZE_RANGE: council size ${requested} is outside [${minSeats}, ${maxSeats}]`)
  }
  let resolved = requested
  if (resolved % 2 === 0) {
    resolved = resolved - 1 >= minSeats ? resolved - 1 : resolved + 1
  }
  if (resolved % 2 === 0 || resolved < minSeats || resolved > maxSeats) {
    throw new RangeError(`E_COUNCIL_SIZE_ODD: no odd council size in [${minSeats}, ${maxSeats}] fits ${requested}`)
  }
  return resolved
}

/**
 * Plan an odd council with exactly one double-weight security seat.
 * Regular seats come from the enabled agent roster when `agents` is supplied (optionally
 * restricted/ordered by `selectedAgentIds`), else from the legacy `areas` pool.
 * @param {{ size?: number, minSeats?: number, maxSeats?: number,
 *           securityWeight?: number, areas?: string[] | string,
 *           securitySeatRequired?: boolean, agents?: object[],
 *           selectedAgentIds?: string[] }} input
 * @returns {{ size: number, totalWeight: number,
 *             seats: Array<object>, securitySeatId: string }}
 */
export function planCouncil({
  size, minSeats, maxSeats, securityWeight, areas, securitySeatRequired, agents, selectedAgentIds,
} = {}) {
  const min = minSeats === undefined || minSeats === null ? 3 : minSeats
  const max = maxSeats === undefined || maxSeats === null ? 7 : maxSeats
  if (!Number.isInteger(min) || min < 3 || min % 2 === 0) {
    throw new RangeError(`E_MIN_SEATS: minSeats must be an odd integer >= 3 (got ${String(minSeats)})`)
  }
  if (!Number.isInteger(max) || max < min || max % 2 === 0) {
    throw new RangeError(`E_MAX_SEATS: maxSeats must be an odd integer >= minSeats (got ${String(maxSeats)})`)
  }
  const weight = securityWeight === undefined || securityWeight === null ? SECURITY_WEIGHT_KEY : securityWeight
  if (!Number.isInteger(weight) || weight < 2) {
    throw new RangeError(`E_SECURITY_WEIGHT: securityWeight must be an integer >= 2 (got ${String(securityWeight)})`)
  }
  const resolvedSize = resolveSize({ size, minSeats: min, maxSeats: max })
  // Agents win over areas: the roster is the seat pool the user enabled.
  const agentPool = resolveAgentPool({ agents, selectedAgentIds })
  const areaPool = agentPool === null ? resolveAreaPool(areas) : null
  // The security seat is the one privileged seat (double weight). A deployment
  // can disable it; the council then seats the same ODD count all at weight 1,
  // so the weighted lock still cannot tie 50/50.
  const withSecurity = securitySeatRequired === undefined ? true : securitySeatRequired !== false
  const seats = []
  const regularCount = withSecurity ? resolvedSize - 1 : resolvedSize
  for (let index = 1; index <= regularCount; index += 1) {
    if (agentPool === null) {
      seats.push(areaSeat(areaPool[(index - 1) % areaPool.length], index))
    } else {
      seats.push(agentSeat(agentPool[(index - 1) % agentPool.length], index))
    }
  }
  let securitySeatId
  if (withSecurity) {
    const securityIndex = resolvedSize
    securitySeatId = `seat-${securityIndex}`
    seats.push({
      id: securitySeatId,
      index: securityIndex,
      role: SECURITY_AREA,
      area: SECURITY_AREA,
      name: SECURITY_AREA,
      weight,
      kind: 'security',
      brief: briefFor(SECURITY_AREA),
    })
  }
  const totalWeight = seats.reduce((sum, seat) => sum + seat.weight, 0)
  return {
    size: resolvedSize,
    totalWeight,
    seats,
    ...securitySeatId === undefined ? {} : { securitySeatId },
  }
}

/**
 * Validate one seat vote.
 * @param {{ seatId?: unknown, revisionId?: unknown, verdict?: unknown, findings?: unknown, summary?: unknown }} vote
 * @returns {{ ok: true, verdict: 'approve' | 'reject' } | { ok: false, reason: string }}
 */
export function validateVote(vote) {
  if (!isPlainObject(vote)) return { ok: false, reason: 'BAD_VOTE' }
  const seatId = readString(vote.seatId)
  if (!seatId) return { ok: false, reason: 'MISSING_SEAT_ID' }
  const revisionId = readString(vote.revisionId)
  if (!revisionId) return { ok: false, reason: 'MISSING_REVISION_ID' }
  if (typeof vote.verdict !== 'string') return { ok: false, reason: 'UNKNOWN_VERDICT' }
  const verdict = vote.verdict.trim().toLowerCase()
  if (verdict !== 'approve' && verdict !== 'reject') return { ok: false, reason: 'UNKNOWN_VERDICT' }
  if (vote.findings !== undefined && vote.findings !== null && !Array.isArray(vote.findings)) {
    return { ok: false, reason: 'BAD_FINDINGS' }
  }
  return { ok: true, verdict }
}

/**
 * The single source of truth for weighted vote counting.
 * @param {{ seats?: object[], votes?: object[], revisionId?: string }} input
 * @returns {object} tally (see docs/CONTRACTS.md §3)
 */
export function tallyVotes({ seats, votes, revisionId } = {}) {
  const revision = readString(revisionId)
  if (!revision) throw new TypeError('tallyVotes requires a revisionId string')
  const roster = Array.isArray(seats) ? seats : []
  const normalizedSeats = roster.map((seat, index) => {
    const weight = isPlainObject(seat) && Number.isInteger(seat.weight) && seat.weight > 0
      ? seat.weight
      : REGULAR_WEIGHT
    return { seatId: seatIdOf(seat) || `seat-${index + 1}`, weight }
  })
  const seatById = new Map()
  for (const seat of normalizedSeats) {
    if (!seatById.has(seat.seatId)) seatById.set(seat.seatId, seat)
  }
  const accepted = new Map()
  const invalidSeats = new Set()
  let invalidVoteCount = 0
  let duplicateVoteCount = 0
  for (const vote of Array.isArray(votes) ? votes : []) {
    if (!isPlainObject(vote)) {
      invalidVoteCount += 1
      continue
    }
    const seatId = readString(vote.seatId)
    const knownSeat = seatId ? seatById.get(seatId) : undefined
    const check = validateVote(vote)
    if (!check.ok) {
      invalidVoteCount += 1
      if (knownSeat !== undefined && !accepted.has(seatId)) invalidSeats.add(seatId)
      continue
    }
    if (readString(vote.revisionId) !== revision) {
      if (accepted.has(seatId)) duplicateVoteCount += 1
      continue
    }
    if (knownSeat === undefined) {
      invalidVoteCount += 1
      continue
    }
    if (accepted.has(seatId)) {
      duplicateVoteCount += 1
      continue
    }
    accepted.set(seatId, check.verdict)
  }
  const seatResults = []
  let totalWeight = 0
  let approvedWeight = 0
  let rejectedWeight = 0
  let invalidWeight = 0
  let missingWeight = 0
  for (const seat of normalizedSeats) {
    totalWeight += seat.weight
    const verdict = accepted.get(seat.seatId)
      ?? (invalidSeats.has(seat.seatId) ? 'invalid' : 'missing')
    const valid = verdict === 'approve' || verdict === 'reject'
    if (verdict === 'approve') approvedWeight += seat.weight
    else if (verdict === 'reject') rejectedWeight += seat.weight
    else if (verdict === 'invalid') invalidWeight += seat.weight
    else missingWeight += seat.weight
    seatResults.push({ seatId: seat.seatId, weight: seat.weight, verdict, valid })
  }
  return {
    revisionId: revision,
    totalWeight,
    approvedWeight,
    rejectedWeight,
    invalidWeight,
    missingWeight,
    approvedWeightShare: totalWeight === 0 ? 0 : approvedWeight / totalWeight,
    threshold: APPROVAL_THRESHOLD,
    approved: assertLock({ approvedWeight, totalWeight }),
    seats: seatResults,
    invalidVoteCount,
    duplicateVoteCount,
  }
}

/**
 * Explicit lock predicate: approvedWeight * 4 > totalWeight * 3.
 * @param {{ approvedWeight?: unknown, totalWeight?: unknown }} input
 * @returns {boolean}
 */
export function assertLock({ approvedWeight, totalWeight } = {}) {
  if (typeof approvedWeight !== 'number' || typeof totalWeight !== 'number'
    || !Number.isFinite(approvedWeight) || !Number.isFinite(totalWeight)) {
    throw new TypeError('assertLock requires numeric approvedWeight and totalWeight')
  }
  return approvedWeight * 4 > totalWeight * 3
}

/**
 * One-line explanation of a tally for the UI/report.
 * @param {object | undefined} tally
 * @returns {string}
 */
export function explainTally(tally) {
  const input = isPlainObject(tally) ? tally : {}
  const approvedWeight = Number.isFinite(input.approvedWeight) ? input.approvedWeight : 0
  const totalWeight = Number.isFinite(input.totalWeight) ? input.totalWeight : 0
  const share = totalWeight === 0 ? 0 : approvedWeight / totalWeight
  const percent = `${(share * 100).toFixed(1).replace(/\.0$/, '')}%`
  const approved = assertLock({ approvedWeight, totalWeight })
  return `${approvedWeight}/${totalWeight} (${percent}) — ${approved ? 'approved' : 'NOT approved'}; the lock needs more than 75% of assigned weight`
}

/** Revision id of a plain revision-like object. */
function revisionIdOf(revision) {
  if (!isPlainObject(revision)) return ''
  return readString(revision.id) || readString(revision.revisionId)
}

/** Revision content summary used to detect a no-op revision. */
function revisionSummaryOf(revision) {
  if (!isPlainObject(revision)) return null
  for (const key of ['summary', 'changeSummary', 'digest', 'patch']) {
    const value = revision[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return null
}

/** Stable signature of a verdict list, [] when unusable. */
function verdictSignature(verdicts) {
  if (!Array.isArray(verdicts)) return ''
  return verdicts
    .map(entry => {
      if (typeof entry === 'string') return entry.trim().toLowerCase()
      if (!isPlainObject(entry)) return ''
      return `${readString(entry.seatId)}:${readString(entry.verdict).toLowerCase()}`
    })
    .filter(Boolean)
    .sort()
    .join('|')
}

/**
 * Did a round produce a genuinely new revision?
 * @param {{ previousRevision?: object, nextRevision?: object,
 *           previousVerdicts?: object[], nextVerdicts?: object[] }} input
 * @returns {{ progressed: boolean, reason: 'new-revision' | 'identical-revision' | 'no-change-summary' }}
 */
export function roundProgress({ previousRevision, nextRevision, previousVerdicts, nextVerdicts } = {}) {
  const previousId = revisionIdOf(previousRevision)
  const nextId = revisionIdOf(nextRevision)
  if (!nextId) return { progressed: false, reason: 'identical-revision' }
  if (previousId && previousId === nextId) {
    return { progressed: false, reason: 'identical-revision' }
  }
  const previousSummary = revisionSummaryOf(previousRevision)
  const nextSummary = revisionSummaryOf(nextRevision)
  if (previousSummary !== null && nextSummary !== null && previousSummary === nextSummary) {
    return { progressed: false, reason: 'no-change-summary' }
  }
  if (previousSummary === null && nextSummary === null) {
    const previousSignature = verdictSignature(previousVerdicts)
    const nextSignature = verdictSignature(nextVerdicts)
    if (previousSignature !== '' && previousSignature === nextSignature) {
      return { progressed: false, reason: 'no-change-summary' }
    }
  }
  return { progressed: true, reason: 'new-revision' }
}
