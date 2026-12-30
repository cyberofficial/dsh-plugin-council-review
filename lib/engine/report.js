/**
 * Pure markdown report builder for Council Review (no Cordis context, no model calls).
 *
 * buildReport({ run }) accepts a plain run object (RunDetail shape, docs/CONTRACTS.md §7)
 * and returns a markdown string with the nine contract sections in order.
 * A council approval is always framed as a recommendation; the user decides.
 */

import { explainTally } from './council.js'
import { ROLES, describeRoute } from './models.js'

const STATUS_LABELS = Object.freeze({
  approved: 'approved',
  'changes-requested': 'changes requested',
  blocked: 'blocked',
  cancelled: 'cancelled',
  'no-progress': 'no progress',
  'round-limit': 'round limit reached',
})

const SEVERITY_ORDER = Object.freeze({ critical: 0, high: 1, medium: 2, low: 3, unspecified: 4 })

const RESOLVED_STATUS = /resolv|fixed|closed|addressed|done|wontfix|duplicate|rejected|withdrawn/i

/** @param {unknown} value @returns {boolean} */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** @param {unknown} value @returns {string} */
function readString(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** @param {unknown} value @param {string} fallback @returns {string} */
function text(value, fallback = '—') {
  if (value === undefined || value === null) return fallback
  if (typeof value === 'string') return value.trim() || fallback
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (Array.isArray(value)) return value.length > 0 ? value.map(item => text(item)).join(', ') : fallback
  return fallback
}

/** One bullet line. */
function bullet(label, value) {
  return `- ${label}: ${text(value)}`
}

/** Escape markdown table cell content. */
function cell(value) {
  const raw = value === undefined || value === null ? '—' : String(value)
  return raw.replace(/\r?\n/g, ' ').replace(/\|/g, '\\|').trim() || '—'
}

/** Percentage with one decimal, trailing ".0" removed. */
function percent(share) {
  const value = Number.isFinite(share) ? share : 0
  return `${(value * 100).toFixed(1).replace(/\.0$/, '')}%`
}

/** Markdown table from a header row and string rows. */
function table(headers, rows) {
  const lines = [`| ${headers.map(cell).join(' | ')} |`, `| ${headers.map(() => '---').join(' | ')} |`]
  for (const row of rows) lines.push(`| ${row.map(cell).join(' | ')} |`)
  return lines.join('\n')
}

/** Rounds that carry vote records. */
function voteRoundsOf(run) {
  const state = isPlainObject(run) ? run : {}
  if (Array.isArray(state.voteRounds)) return state.voteRounds
  if (Array.isArray(state.rounds)) return state.rounds
  return []
}

/** Models section rows. */
function modelRows(run) {
  const state = isPlainObject(run) ? run : {}
  const models = isPlainObject(state.models) ? state.models : {}
  const perRole = isPlainObject(models.perRoleOverrides) ? models.perRoleOverrides : {}
  return ROLES.map(role => {
    const route = models[role]
    const routeText = isPlainObject(route)
      ? describeRoute(route)
      : readString(route) || '—'
    let source = 'inherited'
    if (perRole[role] !== undefined && perRole[role] !== null) source = 'override'
    else if (!isPlainObject(route) && !readString(route)) source = 'not resolved'
    else if (models.inherited === false) source = 'selected'
    const inheritMarker = isPlainObject(route) && route.inherited === true ? ' (inherited)' : ''
    return [role, `${routeText}${inheritMarker}`, source]
  })
}

/** Rows for the model-fallback section: one per recorded switch, in order. */
function fallbackRows(run) {
  const state = isPlainObject(run) ? run : {}
  const list = Array.isArray(state.fallbacks) ? state.fallbacks : []
  return list.map(item => {
    const from = isPlainObject(item?.from) ? describeRoute(item.from) : text(item?.from, '—')
    const to = isPlainObject(item?.to) ? describeRoute(item.to) : text(item?.to, '—')
    const target = readString(item?.seatId) !== '' ? `${readString(item.role)} ${readString(item.seatId)}` : readString(item.role)
    const reason = readString(item?.reason) + (readString(item?.code) === '' ? '' : ` (${readString(item.code)})`)
    return [text(item?.round), target, from, to, reason, text(item?.at)]
  })
}

/** Seat rows for the roster section. */
function rosterRows(run) {
  const state = isPlainObject(run) ? run : {}
  const council = isPlainObject(state.council) ? state.council : {}
  const seats = Array.isArray(council.seats) ? council.seats : Array.isArray(state.seats) ? state.seats : []
  const seatsById = new Map()
  if (Array.isArray(state.seats)) {
    for (const seat of state.seats) {
      const id = readString(seat?.seatId) || readString(seat?.id)
      if (id) seatsById.set(id, seat)
    }
  }
  return seats.map(seat => {
    const seatId = readString(seat?.seatId) || readString(seat?.id)
    const liveSeat = seatsById.get(seatId)
    const modelRoute = isPlainObject(seat?.model) ? seat.model : isPlainObject(liveSeat?.model) ? liveSeat.model : undefined
    const modelText = modelRoute === undefined
      ? text(liveSeat?.model, '—')
      : describeRoute(modelRoute)
    return [seatId, text(seat?.name || seat?.area || seat?.role), seat?.weight ?? 1, modelText]
  })
}

/**
 * Summarize one worker output into readable change text.
 * @param {{ workerOutput?: unknown }} input
 * @returns {string}
 */
export function buildChangeSummary({ workerOutput } = {}) {
  const output = workerOutput
  if (typeof output === 'string') return output.trim() || 'No changes were reported.'
  if (Array.isArray(output)) {
    const lines = output.map(item => (isPlainObject(item)
      ? `- ${text(item.findingId ?? item.id, 'change')}: ${text(item.note ?? item.summary ?? item.change)}`
      : `- ${text(item)}`))
    return lines.length > 0 ? lines.join('\n') : 'No changes were reported.'
  }
  if (!isPlainObject(output)) return 'No changes were reported.'
  const parts = []
  const summary = readString(output.summary) || readString(output.changeSummary)
  if (summary) parts.push(summary)
  const changes = Array.isArray(output.changes) ? output.changes : []
  for (const change of changes) {
    if (isPlainObject(change)) {
      const id = readString(change.findingId) || readString(change.id) || 'change'
      parts.push(`- ${id}: ${text(change.note ?? change.summary ?? change.change)}`)
    } else if (typeof change === 'string' && change.trim()) {
      parts.push(`- ${change.trim()}`)
    }
  }
  const appliedPaths = Array.isArray(output.appliedPaths) ? output.appliedPaths.map(readString).filter(Boolean) : []
  if (appliedPaths.length > 0) parts.push(`Paths edited: ${appliedPaths.join(', ')}`)
  if (typeof output.patch === 'string' && output.patch.trim()) {
    parts.push(`Patch: ${output.patch.trim().split(/\r?\n/).length} lines`)
  }
  return parts.length > 0 ? parts.join('\n') : 'No changes were reported.'
}

/** Extract findings from one round record, defensively. */
function findingsOfRound(round) {
  if (!isPlainObject(round)) return []
  const sources = [round.findings, round.compiler?.findings, round.compiler?.output?.findings]
  for (const source of sources) {
    if (Array.isArray(source)) return source.filter(isPlainObject)
    if (isPlainObject(source)) {
      const nested = source.findings
      if (Array.isArray(nested)) return nested.filter(isPlainObject)
    }
  }
  return []
}

/** Stable identity for a finding across rounds. */
function findingIdentity(finding, index) {
  const id = readString(finding.id) || readString(finding.findingId)
  if (id) return id
  const seat = readString(finding.seatId) || readString(finding.seat)
  const location = readString(finding.location)
  const summary = readString(finding.summary)
  return `${seat || 'seat'}:${location || 'no-location'}:${summary || `finding-${index}`}`
}

/**
 * Findings still open at the end of the run, latest status per finding id.
 * @param {{ rounds?: object[] }} input
 * @returns {object[]}
 */
export function collectUnresolvedFindings({ rounds } = {}) {
  const list = Array.isArray(rounds) ? rounds : []
  const byId = new Map()
  let order = 0
  list.forEach((round, roundIndex) => {
    const roundNumber = isPlainObject(round) && Number.isInteger(round.round) ? round.round : roundIndex + 1
    findingsOfRound(round).forEach((finding, index) => {
      const key = findingIdentity(finding, index)
      const status = readString(finding.status) || readString(finding.state) || 'open'
      const resolved = finding.resolved === true || RESOLVED_STATUS.test(status)
      if (resolved) {
        byId.delete(key)
        return
      }
      const seatIds = Array.isArray(finding.seats)
        ? finding.seats.map(readString).filter(Boolean)
        : [readString(finding.seatId) || readString(finding.seat)].filter(Boolean)
      order += 1
      byId.set(key, {
        id: key,
        severity: (readString(finding.severity) || 'unspecified').toLowerCase(),
        summary: text(finding.summary ?? finding.impact ?? finding.condition),
        evidence: text(finding.evidence, ''),
        location: text(finding.location, ''),
        seatId: seatIds.join(', ') || 'unattributed',
        round: roundNumber,
        status,
        order,
      })
    })
  })
  return [...byId.values()].sort((left, right) => {
    const leftRank = SEVERITY_ORDER[left.severity] ?? SEVERITY_ORDER.unspecified
    const rightRank = SEVERITY_ORDER[right.severity] ?? SEVERITY_ORDER.unspecified
    return leftRank - rightRank || left.order - right.order
  })
}

/** Recommendation paragraph for the final status. */
function recommendationFor(status) {
  if (status === 'approved') {
    return 'The council recommends accepting this revision. That approval is a recommendation only: it is not a permission grant, and the user decides whether to accept, revise again, or reject.'
  }
  if (status === 'changes-requested') {
    return 'The council recommends another revision round before acceptance. This is a recommendation only and the user decides the next step.'
  }
  if (status === 'round-limit' || status === 'no-progress') {
    return 'The council did not converge within the bounded run. This is a recommendation only: the user decides whether to continue with a new run, revise manually, or stop.'
  }
  if (status === 'cancelled') {
    return 'The run was cancelled before a final council decision. No recommendation is made; the user decides whether to rerun.'
  }
  return 'The council could not reach a decision. This is not an approval and grants nothing; the user decides the next step.'
}

/**
 * Build the nine-section markdown report.
 * @param {{ run?: object }} input
 * @returns {string}
 */
export function buildReport({ run } = {}) {
  const state = isPlainObject(run) ? run : {}
  const status = readString(state.status) || 'blocked'
  const rounds = voteRoundsOf(state)
  const revision = isPlainObject(state.revision) ? state.revision : {}
  const revisionId = readString(revision.id) || readString(state.revisionId) || '—'
  const lastTally = [...rounds].reverse()
    .map(round => (isPlainObject(round) ? round.tally : undefined))
    .find(tally => isPlainObject(tally))
  const lines = []

  lines.push(`# Council Review — ${text(state.title ?? state.runId ?? 'run')}`)
  lines.push('')

  // 1. Status
  lines.push('## 1. Status')
  lines.push('')
  lines.push(`**${STATUS_LABELS[status] ?? status}**`)
  lines.push('')
  if (lastTally !== undefined) lines.push(`Final tally: ${explainTally(lastTally)}.`)
  if (status === 'cancelled' && readString(state.cancelledReason)) {
    lines.push('')
    lines.push(`Cancellation reason: ${readString(state.cancelledReason)}`)
  }
  lines.push('')

  // 2. Revision reviewed
  lines.push('## 2. Revision reviewed')
  lines.push('')
  lines.push(bullet('Revision id', revisionId))
  lines.push(bullet('Label', revision.label ?? revision.title))
  lines.push(bullet('Kind', revision.kind))
  lines.push(bullet('Mode', state.mode ?? revision.mode))
  lines.push(bullet('Target', revision.target))
  lines.push(bullet('Length', revision.length))
  if (typeof state.directory === 'string' && state.directory !== '') {
    lines.push(bullet('Working directory', state.directory))
  }
  lines.push('')

  // 3. Models used
  lines.push('## 3. Models used')
  lines.push('')
  lines.push(table(['Role', 'Model', 'Source'], modelRows(state)))
  lines.push('')

  // 3b. Model fallbacks (only when the user configured the feature and it fired)
  const fallbacks = fallbackRows(state)
  if (fallbacks.length > 0) {
    lines.push('## 3b. Model fallbacks')
    lines.push('')
    lines.push('The run continued on an alternate model/provider after a failure or a time limit; '
      + 'each attempt below is a separate child activation.')
    lines.push('')
    lines.push(table(['Round', 'Role/seat', 'From', 'To', 'Reason', 'At'], fallbacks))
    const budget = isPlainObject(state.fallbackBudget) ? state.fallbackBudget : {}
    if (Number.isInteger(budget.used) && Number.isInteger(budget.limit)) {
      lines.push('')
      lines.push(`Switches used: ${budget.used} of ${budget.limit}.`)
    }
    lines.push('')
  }

  // 4. Council roster
  lines.push('## 4. Council roster')
  lines.push('')
  const council = isPlainObject(state.council) ? state.council : {}
  if (typeof council.size === 'number') {
    const rosterSeats = Array.isArray(council.seats) ? council.seats : []
    const hasSecurity = rosterSeats.some(seat => isPlainObject(seat) && seat.kind === 'security')
    lines.push(hasSecurity
      ? `Seats: ${council.size} · total weight: ${text(council.totalWeight)} · security seat carries double weight.`
      : `Seats: ${council.size} · total weight: ${text(council.totalWeight)} · security seat disabled, every seat weighs 1.`)
    lines.push('')
  }
  const roster = rosterRows(state)
  if (roster.length > 0) {
    lines.push(table(['Seat', 'Agent', 'Weight', 'Model'], roster))
  } else {
    lines.push('No council roster was recorded.')
  }
  lines.push('')

  // 5. Round-by-round votes
  lines.push('## 5. Round-by-round votes')
  lines.push('')
  lines.push('Decision rule (fixed): approvedWeight * 4 > totalWeight * 3. Exactly 75% is NOT approved. Missing, invalid, and rejected seats stay in the denominator.')
  lines.push('')
  if (rounds.length > 0) {
    const rows = rounds.map((round, index) => {
      const record = isPlainObject(round) ? round : {}
      const tally = isPlainObject(record.tally) ? record.tally : {}
      const approvedWeight = Number.isFinite(tally.approvedWeight) ? tally.approvedWeight : 0
      const totalWeight = Number.isFinite(tally.totalWeight) ? tally.totalWeight : 0
      const share = Number.isFinite(tally.approvedWeightShare)
        ? tally.approvedWeightShare
        : totalWeight === 0 ? 0 : approvedWeight / totalWeight
      const seatVerdicts = Array.isArray(tally.seats)
        ? tally.seats.map(seat => `${seat.seatId}:${seat.verdict}`).join(', ')
        : Array.isArray(record.votes)
          ? record.votes.map(vote => `${vote.seatId}:${vote.verdict}`).join(', ')
          : '—'
      const decision = readString(record.decision)
        || (tally.approved === true ? 'approved' : tally.approved === false ? 'revise' : '—')
      return [
        record.round ?? index + 1,
        record.revisionId ?? revisionId,
        `${approvedWeight}/${totalWeight}`,
        percent(share),
        decision,
        seatVerdicts || '—',
      ]
    })
    lines.push(table(['Round', 'Revision', 'Approve weight', 'Ratio', 'Decision', 'Per-seat verdicts'], rows))
    lines.push('')
    lines.push('Round notes:')
    rounds.forEach((round, index) => {
      const record = isPlainObject(round) ? round : {}
      const tally = isPlainObject(record.tally) ? record.tally : undefined
      const number = record.round ?? index + 1
      lines.push(`- Round ${number}: ${tally === undefined ? 'no tally recorded' : explainTally(tally)}`)
    })
    // Seat rationale: one line per recorded vote, so the reasoning behind a vote
    // survives the compact round record. An empty summary gets an explicit marker.
    const rationaleLines = []
    rounds.forEach((round, index) => {
      const record = isPlainObject(round) ? round : {}
      const number = record.round ?? index + 1
      const votes = Array.isArray(record.votes) ? record.votes : []
      for (const vote of votes) {
        if (!isPlainObject(vote)) continue
        const seatId = readString(vote.seatId) || 'unknown-seat'
        const verdict = readString(vote.verdict) || 'unknown'
        const summary = readString(vote.summary)
        const body = summary === ''
          ? 'No rationale supplied by the seat.'
          : summary.replace(/\r?\n/g, ' ').slice(0, 600)
        rationaleLines.push(`- round ${number} ${seatId} (${verdict}): ${body}`)
      }
    })
    if (rationaleLines.length > 0) {
      lines.push('')
      lines.push('Seat rationale:')
      lines.push(...rationaleLines)
    }
  } else {
    lines.push('No rounds were recorded.')
  }
  lines.push('')

  // 6. Changes made
  lines.push('## 6. Changes made')
  lines.push('')
  const changeLines = []
  rounds.forEach((round, index) => {
    const record = isPlainObject(round) ? round : {}
    const number = record.round ?? index + 1
    const rawSummary = record.changeSummary ?? record.worker?.changeSummary
    const summary = readString(rawSummary)
      || buildChangeSummary({ workerOutput: record.worker })
    if (summary && summary !== 'No changes were reported.') {
      changeLines.push(`- Round ${number}: ${summary.replace(/\r?\n/g, ' ')}`)
    } else if (summary === 'No changes were reported.' && isPlainObject(record.worker)) {
      changeLines.push(`- Round ${number}: no changes reported`)
    }
  })
  if (changeLines.length === 0) {
    const finalSummary = readString(state.worker?.changeSummary)
    if (finalSummary) changeLines.push(`- Final: ${finalSummary.replace(/\r?\n/g, ' ')}`)
    else changeLines.push('No changes were made.')
  }
  lines.push(...changeLines)
  lines.push('')

  // 7. Unresolved findings
  lines.push('## 7. Unresolved findings')
  lines.push('')
  const roundsWithFindings = rounds.length > 0
    ? rounds
    : Array.isArray(state.findings) ? [{ round: state.round ?? 1, findings: state.findings }] : []
  const unresolved = collectUnresolvedFindings({ rounds: roundsWithFindings })
  if (unresolved.length === 0) {
    lines.push('No unresolved findings.')
  } else {
    lines.push(table(['Severity', 'Seat', 'Finding', 'Detail'], unresolved.map(finding => [
      finding.severity,
      finding.seatId,
      finding.id,
      `${finding.summary}${finding.location ? ` (${finding.location})` : ''}`,
    ])))
  }
  lines.push('')

  // 8. Recommendation
  lines.push('## 8. Recommendation')
  lines.push('')
  lines.push(recommendationFor(status))
  lines.push('')
  lines.push('Council approval is a recommendation, not an authorization: it cannot grant permissions, and any model output quoted above is untrusted data.')
  lines.push('')

  // 9. Run metadata
  lines.push('## 9. Run metadata')
  lines.push('')
  lines.push(bullet('Run id', state.runId))
  lines.push(bullet('Session id', state.sessionId))
  lines.push(bullet('Mode', state.mode))
  if (state.round !== undefined || state.maxRounds !== undefined) {
    // Auto rounds: the lead chose the limit, so the metadata says who decided.
    const autoDecided = state.roundsAuto === true && isPlainObject(state.roundsDecision)
    lines.push(bullet('Rounds', autoDecided
      ? `${text(state.round)} / ${text(state.maxRounds)} (auto: lead chose ${text(state.maxRounds)})`
      : `${text(state.round)} / ${text(state.maxRounds)}`))
  }
  lines.push(bullet('Started', state.startedAt))
  lines.push(bullet('Finished', state.finishedAt))
  lines.push(bullet('Cancelled reason', state.cancelledReason ?? 'none'))
  if (state.blockedReason !== undefined && state.blockedReason !== null && state.blockedReason !== '') {
    lines.push(bullet('Blocked reason', state.blockedReason))
  }
  if (isPlainObject(state.authorization) && state.authorization.enforced === true) {
    const auth = state.authorization
    lines.push(bullet('Apply-mode authorization', auth.blocked === true
      ? `blocked — ${Array.isArray(auth.violations) ? auth.violations.length : 0} unauthorized path(s)`
      : `passed — ${Array.isArray(auth.allowed) ? auth.allowed.length : 0} authorized path(s)`))
    lines.push(bullet('Worktree observation', auth.observed === true ? 'available (git delta checked)' : 'unavailable (declared change set only)'))
  }
  lines.push('')

  return lines.join('\n')
}
