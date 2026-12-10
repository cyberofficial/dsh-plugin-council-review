/*
 * Council Room — browser half, part 10 of the concatenated client bundle.
 *
 * Owned contributions:
 *   1. a custom `council_review` tool row with an Open Council Room action;
 *   2. a right-aligned session-header button that hosts the room modal;
 *   3. the courtroom: lead bench, current revision at the center, the actual
 *      reviewer seats around it (seat count from the run), compiler and worker
 *      desks, round indicator, models, seat statuses, weighted tally from the
 *      run's own threshold, timeline-driven transitions, narrow-screen list;
 *   4. read-only seat history: clicking a seat opens its real DSH child
 *      session in the native right sidebar (public `ctx.sidebarRight`
 *      opener), with a per-seat round switcher and an explicit unavailable
 *      state.
 *
 * Everything displayed comes from the plugin's same-origin API
 * (docs/CONTRACTS.md §7). No model is called from this file, nothing here can
 * grant permissions, and the transcript viewer is read-only by construction
 * (it is the native Subagent chat resource, not a renderer of our own).
 */

css(`
.dshCouncilRoomBadge{display:inline-block;width:7px;height:7px;border-radius:50%;background:var(--dsw-alias-state-success-primary,var(--dsw-alias-brand-primary));margin-left:4px;vertical-align:middle}
.dshCouncilToolRow{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:13px;line-height:18px;color:var(--dsw-alias-label-primary)}
.dshCouncilToolSummary{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-secondary,var(--dsw-alias-label-primary));max-width:46ch}
.dshCouncilToolMeta{font-size:12px;color:var(--dsw-alias-label-tertiary,var(--dsw-alias-label-secondary,var(--dsw-alias-label-primary)))}
.dshCouncilRoom{position:fixed;top:0;bottom:0;left:0;z-index:1250;display:flex;flex-direction:column;background:var(--dsw-alias-bg-base,var(--dsw-alias-bg-layer-1));color:var(--dsw-alias-label-primary);transition:right .18s ease}
.dshCouncilRoomHead{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:10px 16px;border-bottom:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1)}
.dshCouncilRoomHeadMain{display:flex;align-items:center;gap:10px;min-width:0;flex-wrap:wrap}
.dshCouncilRoomTitle{margin:0;font-size:16px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:52ch}
.dshCouncilRoomActions{display:flex;align-items:center;gap:8px}
.dshCouncilRoomBody{flex:1;min-height:0;display:grid;grid-template-columns:minmax(0,1fr) 320px;grid-template-rows:minmax(0,1fr);overflow:hidden}
.dshCouncilMain{min-width:0;overflow:auto;padding:16px 18px 28px;display:flex;flex-direction:column;gap:16px}
.dshCouncilSide{min-width:0;overflow:auto;border-left:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);padding:12px 14px 24px;display:flex;flex-direction:column;gap:12px}
.dshCouncilBench{display:flex;align-items:center;gap:12px;padding:12px 14px;border:1px solid var(--dsw-alias-brand-primary,var(--dsw-alias-border-l3));border-radius:12px;background:var(--dsw-alias-bg-layer-1);box-shadow:var(--dsw-shadow-lv1,0 1px 2px rgba(0,0,0,.08))}
.dshCouncilBenchIcon{display:inline-flex;align-items:center;justify-content:center;width:34px;height:34px;border-radius:10px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-brand-primary,var(--dsw-alias-label-primary));flex:none}
.dshCouncilBenchText{min-width:0;display:flex;flex-direction:column;gap:2px}
.dshCouncilBenchTitle{font-size:13px;font-weight:600}
.dshCouncilBenchSub{font-size:12px;color:var(--dsw-alias-label-secondary,var(--dsw-alias-label-primary));overflow-wrap:anywhere;word-break:break-word}
.dshCouncilBenchPlan{margin:0;font:12px/1.5 var(--ds-font-family-code,monospace);white-space:pre-wrap;overflow-wrap:anywhere;color:var(--dsw-alias-label-secondary,var(--dsw-alias-label-primary))}
.dshCouncilBenchPlanCollapsed{max-height:96px;overflow:hidden}
.dshCouncilBenchPlanExpanded{max-height:none;overflow:visible}
.dshCouncilBenchToggle{align-self:flex-start}
.dshCouncilStage{display:grid;grid-template-columns:minmax(0,1fr);gap:14px}
.dshCouncilProposal{border:1px solid var(--dsw-alias-border-l2);border-radius:12px;background:var(--dsw-alias-bg-layer-1);padding:12px 14px;display:flex;flex-direction:column;gap:8px}
.dshCouncilProposalHead{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.dshCouncilProposalTitle{margin:0;font-size:13px;font-weight:600}
.dshCouncilProposalBody{margin:0;font:12px/1.55 var(--ds-font-family-code,monospace);white-space:pre-wrap;word-break:break-word;overflow:auto;color:var(--dsw-alias-label-secondary,var(--dsw-alias-label-primary))}
.dshCouncilProposalBodyCollapsed{max-height:220px}
.dshCouncilProposalBodyExpanded{max-height:none;overflow:visible}
.dshCouncilProposalToggle{align-self:flex-start}
.dshCouncilSeats{display:grid;grid-template-columns:repeat(var(--dsh-council-cols,3),minmax(0,1fr));gap:10px}
.dshCouncilSeat{border:1px solid var(--dsw-alias-border-l2);border-radius:12px;background:var(--dsw-alias-bg-layer-1);padding:10px 12px;display:flex;flex-direction:column;gap:6px;text-align:left;cursor:pointer;font:inherit;color:inherit;transition:border-color .14s ease,background .14s ease}
.dshCouncilSeat:hover,.dshCouncilSeat:focus-visible{border-color:var(--dsw-alias-border-l4,var(--dsw-alias-border-l3));background:var(--dsw-alias-bg-layer-2)}
.dshCouncilSeat:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,var(--dsw-alias-border-l4));outline-offset:1px}
.dshCouncilSeatVoted{border-color:var(--dsw-alias-state-success-primary,var(--dsw-alias-border-l3))}
.dshCouncilSeatFailed{border-color:var(--dsw-alias-state-error-primary,var(--dsw-alias-border-l3))}
.dshCouncilSeatRejected{border-color:var(--dsw-alias-state-error-primary,var(--dsw-alias-border-l3))}
.dshCouncilSeatReviewing{border-color:var(--dsw-alias-border-l3);background:var(--dsw-alias-bg-layer-2)}
.dshCouncilSeatTop{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.dshCouncilSeatName{font-size:13px;font-weight:600}
.dshCouncilSeatMeta{font-size:11px;color:var(--dsw-alias-label-tertiary,var(--dsw-alias-label-secondary,var(--dsw-alias-label-primary)))}
.dshCouncilSeatModel{font-size:11px;color:var(--dsw-alias-label-secondary,var(--dsw-alias-label-primary));overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dshCouncilVote{display:flex;flex-direction:column;gap:6px;border-top:1px solid var(--dsw-alias-border-l2);padding-top:8px}
.dshCouncilVoteSummary{margin:0;white-space:pre-wrap;overflow-wrap:anywhere;font-size:12px;line-height:1.45;color:var(--dsw-alias-label-secondary,var(--dsw-alias-label-primary))}
.dshCouncilVoteFindings{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:6px}
.dshCouncilVoteFinding{border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-layer-1);padding:6px 8px;display:flex;flex-direction:column;gap:2px}
.dshCouncilVoteFindingHead{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.dshCouncilVoteFindingLocation{font-size:11px;color:var(--dsw-alias-label-secondary,var(--dsw-alias-label-primary));overflow-wrap:anywhere}
.dshCouncilDesks{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}
.dshCouncilDesk{border:1px dashed var(--dsw-alias-border-l3);border-radius:12px;background:var(--dsw-alias-bg-layer-1);padding:10px 12px;display:flex;flex-direction:column;gap:6px;text-align:left;cursor:pointer;font:inherit;color:inherit}
.dshCouncilDesk:hover,.dshCouncilDesk:focus-visible{background:var(--dsw-alias-bg-layer-2)}
.dshCouncilDeskTitle{display:flex;align-items:center;gap:6px;font-size:13px;font-weight:600}
.dshCouncilDeskBody{font-size:12px;color:var(--dsw-alias-label-secondary,var(--dsw-alias-label-primary));display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden}
.dshCouncilTally{margin:0;border:1px solid var(--dsw-alias-border-l2);border-radius:12px;background:var(--dsw-alias-bg-layer-1);padding:12px 14px;display:flex;flex-direction:column;gap:8px}
.dshCouncilTallyRow{display:flex;align-items:baseline;justify-content:space-between;gap:10px;flex-wrap:wrap}
.dshCouncilTallyFigure{font:600 20px/24px var(--dsw-font-family,inherit)}
.dshCouncilTallyBar{position:relative;height:10px;border-radius:999px;background:var(--dsw-alias-bg-layer-2);overflow:hidden}
.dshCouncilTallyBarFill{height:100%;border-radius:999px;background:var(--dsw-alias-state-success-primary,var(--dsw-alias-brand-primary));transition:width .3s ease}
.dshCouncilTallyBarFillRejected{background:var(--dsw-alias-state-warn-primary,var(--dsw-alias-label-secondary))}
.dshCouncilTallyThreshold{position:absolute;top:-3px;bottom:-3px;width:2px;background:var(--dsw-alias-label-primary);opacity:.75}
.dshCouncilRounds{display:flex;flex-direction:column;gap:8px}
.dshCouncilRoundRow{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:12px}
.dshCouncilRoundLabel{font-weight:600;font-size:12px}
.dshCouncilTimeline{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:6px;max-height:230px;overflow:auto}
.dshCouncilTimelineRow{display:flex;gap:8px;font-size:12px;color:var(--dsw-alias-label-secondary,var(--dsw-alias-label-primary))}
.dshCouncilTimelineTime{font:11px var(--ds-font-family-code,monospace);color:var(--dsw-alias-label-tertiary,var(--dsw-alias-label-secondary));flex:none}
.dshCouncilTimelinePhase{font-weight:600;color:var(--dsw-alias-label-primary);flex:none}
.dshCouncilList{display:flex;flex-direction:column;gap:6px}
.dshCouncilListRow{display:flex;align-items:center;gap:8px;flex-wrap:wrap;width:100%;text-align:left;font:inherit;color:inherit;background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l2);border-radius:10px;padding:8px 10px;cursor:pointer}
.dshCouncilListRow:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,var(--dsw-alias-border-l4));outline-offset:1px}
.dshCouncilReport{margin:0;font:11px/1.5 var(--ds-font-family-code,monospace);white-space:pre-wrap;word-break:break-word;background:var(--dsw-alias-bg-layer-2);border-radius:10px;padding:10px;max-height:280px;overflow:auto}
.dshCouncilRunPicker{display:flex;gap:6px;flex-wrap:wrap}
.dshCouncilRunChip{font:11px/16px var(--ds-font-family-code,monospace);border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-secondary,var(--dsw-alias-label-primary));border-radius:999px;padding:2px 8px;cursor:pointer}
.dshCouncilRunChipActive{border-color:var(--dsw-alias-brand-primary,var(--dsw-alias-border-l4));color:var(--dsw-alias-label-primary)}
.dshCouncilHistoryEmpty{font-size:12px;color:var(--dsw-alias-label-secondary,var(--dsw-alias-label-primary));display:flex;flex-direction:column;gap:8px}
.dshCouncilHistoryRound{display:flex;gap:6px;flex-wrap:wrap}
.dshCouncilAnnounce{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
.dshCouncilEmpty{display:flex;flex-direction:column;align-items:flex-start;gap:10px;padding:28px 18px;font-size:13px;color:var(--dsw-alias-label-secondary,var(--dsw-alias-label-primary))}
.dshCouncilPhase-enter{animation:dshCouncilSeatIn .2s ease}
@keyframes dshCouncilSeatIn{from{opacity:.55;transform:translateY(2px)}to{opacity:1;transform:none}}
@media (max-width:1100px){.dshCouncilRoomBody{grid-template-columns:minmax(0,1fr)}.dshCouncilSide{border-left:none;border-top:1px solid var(--dsw-alias-border-l2)}}
`)

/* ------------------------------------------------------------------ *
 * Shared room state: the tool row and the header button both open the
 * same room. Only the header button hosts the modal, so two mounts can
 * never stack two overlays.
 * ------------------------------------------------------------------ */

const ROOM_CHANNEL = {
  /** @type {string | null} */
  runId: null,
  /** @type {string | null} */
  sessionId: null,
  /** @type {Set<Function>} */
  listeners: new Set(),
}

/** Notify room listeners. */
function emitRoom() {
  for (const listener of ROOM_CHANNEL.listeners) {
    try { listener() } catch { /* a listener must never break the click */ }
  }
}

/**
 * Open the room for one run (or for the newest run of a session).
 * @param {{ runId?: string | null, sessionId?: string | null }} target - room target.
 */
function openRoom(target) {
  ROOM_CHANNEL.runId = target.runId || null
  ROOM_CHANNEL.sessionId = target.sessionId || null
  emitRoom()
}

/** Close the room. */
function closeRoom() {
  ROOM_CHANNEL.runId = null
  ROOM_CHANNEL.sessionId = null
  emitRoom()
}

/** Subscribe to room state. */
function useRoomChannel() {
  const [, force] = React.useState(0)
  React.useEffect(() => {
    const listener = () => force(value => value + 1)
    ROOM_CHANNEL.listeners.add(listener)
    return () => { ROOM_CHANNEL.listeners.delete(listener) }
  }, [])
  return { runId: ROOM_CHANNEL.runId, sessionId: ROOM_CHANNEL.sessionId }
}

/* ------------------------------------------------------------------ *
 * Data helpers
 * ------------------------------------------------------------------ */

/** Fetch one run document. */
async function fetchRun(runId) {
  const body = await api('/runs?runId=' + encodeURIComponent(runId))
  return body && body.run ? body.run : null
}

/** Fetch run summaries, newest first, optionally for one session. */
async function fetchRuns(sessionId) {
  const query = typeof sessionId === 'string' && sessionId !== ''
    ? '?sessionId=' + encodeURIComponent(sessionId)
    : ''
  const body = await api('/runs' + query)
  return Array.isArray(body && body.runs) ? body.runs : []
}

/** The last tally of a run, if any. */
function lastVoteRound(run) {
  const rounds = Array.isArray(run && run.voteRounds) ? run.voteRounds : []
  for (let index = rounds.length - 1; index >= 0; index -= 1) {
    const round = rounds[index]
    if (round && typeof round === 'object' && round.tally && typeof round.tally === 'object') return round
  }
  return null
}

/** Weight label, e.g. "3/4". */
function tallyHead(tally) {
  if (!tally || typeof tally !== 'object') return '—'
  const approved = Number.isFinite(tally.approvedWeight) ? tally.approvedWeight : 0
  const total = Number.isFinite(tally.totalWeight) ? tally.totalWeight : 0
  return String(approved) + '/' + String(total)
}

/** Approval share 0..1 with a 0 fallback. */
function tallyShare(tally) {
  if (!tally || typeof tally !== 'object') return 0
  if (Number.isFinite(tally.approvedWeightShare)) return Math.max(0, Math.min(1, tally.approvedWeightShare))
  const approved = Number.isFinite(tally.approvedWeight) ? tally.approvedWeight : 0
  const total = Number.isFinite(tally.totalWeight) ? tally.totalWeight : 0
  return total > 0 ? approved / total : 0
}

/** Fixed product threshold; the payload is authoritative when present. */
function tallyThreshold(tally) {
  return tally && Number.isFinite(tally.threshold) ? tally.threshold : 0.75
}

/** Whether the payload says the council approved this round. */
function tallyApproved(tally) {
  return Boolean(tally && tally.approved === true)
}

/** Verdict label for one seat vote row. */
function verdictLabel(verdict) {
  if (verdict === 'approve') return 'Approve'
  if (verdict === 'reject') return 'Reject'
  if (verdict === 'missing') return 'No vote'
  if (verdict === 'invalid') return 'Invalid'
  return String(verdict || 'Unknown')
}

/** Round budget label: "auto" while the lead has not decided the round count. */
function roundsLabel(run) {
  const maxRounds = run && run.maxRounds
  if (run && run.roundsAuto === true && !(Number.isInteger(maxRounds) && maxRounds > 0)) return 'auto'
  return String(maxRounds || 0)
}

/** One-line status tone for a pill. */
function statusTone(status) {
  if (status === 'approved') return 'success'
  if (status === 'changes-requested' || status === 'round-limit' || status === 'no-progress') return 'warn'
  if (status === 'blocked' || status === 'cancelled') return 'danger'
  return 'neutral'
}

/** Whether a run status still receives updates. */
function runLive(run) {
  if (!run || typeof run !== 'object') return false
  return !isTerminal(run.status)
}

/** Seat status tone. */
function seatTone(seat) {
  if (!seat) return 'neutral'
  if (seat.status === 'voted') return 'success'
  if (seat.status === 'failed') return 'danger'
  if (seat.status === 'reviewing') return 'accent'
  return 'neutral'
}

/** Phase label for a timeline event. */
function phaseLabel(phase) {
  const labels = {
    planning: 'Lead planning', planned: 'Council seated', reviewing: 'Reviewing',
    'capacity-wait': 'Waiting for a slot',
    fallback: 'Model fallback', 'fallback-exhausted': 'Fallback exhausted',
    reviewing_started: 'Review started', tallied: 'Votes tallied', compiling: 'Compiler at work',
    compiled: 'Brief compiled', revising: 'Worker revising', revised: 'Revision submitted',
    approved: 'Approved', 'round-limit': 'Round limit', 'no-progress': 'No progress',
    'rounds-decided': 'Rounds decided',
    cancelled: 'Cancelled', blocked: 'Blocked', failed: 'Failed', finished: 'Finished',
  }
  return labels[phase] || String(phase || 'Update').replace(/-/gu, ' ')
}

/** Section heading. */
function RoomHeading(props) {
  return h('h3', { className: 'dshCouncilSectionTitle' }, props.children)
}

/* ------------------------------------------------------------------ *
 * Tally: the single source of truth for the room's verdict.
 * Exactly 75% never renders as approved because `approved` comes from
 * the host's own application of approvedWeight*4 > totalWeight*3.
 * ------------------------------------------------------------------ */

function TallyPanel({ tally, run }) {
  if (!tally) {
    const seats = run && Array.isArray(run.seats) ? run.seats : []
    const verdicts = seats.filter(seat => seat && (seat.verdict === 'approve' || seat.verdict === 'reject'))
    if (verdicts.length > 0) {
      const council = run && run.council && typeof run.council === 'object' ? run.council : {}
      const weightOf = seat => (Number.isFinite(seat.weight) ? seat.weight : seat.kind === 'security' ? 2 : 1)
      let approvedWeight = 0
      let rejectedWeight = 0
      let pending = 0
      let failed = 0
      seats.forEach(seat => {
        if (!seat || typeof seat !== 'object') return
        if (seat.verdict === 'approve') approvedWeight += weightOf(seat)
        else if (seat.verdict === 'reject') rejectedWeight += weightOf(seat)
        else pending += 1
        if (seat.status === 'failed') failed += 1
      })
      const totalWeight = Number.isFinite(council.totalWeight) ? council.totalWeight : seats.reduce((sum, seat) => sum + weightOf(seat), 0)
      const threshold = Number.isFinite(council.threshold) ? council.threshold : 0.75
      const thresholdPct = Math.round(threshold * 100)
      return h('div', { className: 'dshCouncilTally' },
        h('div', { className: 'dshCouncilTallyRow' },
          h(RoomHeading, null, 'Weighted vote'),
          h(Pill, { tone: 'neutral' }, 'Voting'),
        ),
        h('div', {
          className: 'dshCouncilTallyRow',
          title: 'Live vote: ' + String(approvedWeight) + ' approved weight, ' + String(rejectedWeight) + ' rejected weight, ' + String(pending) + ' seats pending',
        },
          h('span', { className: 'dshCouncilTallyFigure' }, String(approvedWeight) + '/' + String(totalWeight)),
          h('span', { className: 'dshCouncilToolMeta' }, String(verdicts.length) + ' of ' + String(seats.length) + ' seats voted - threshold ' + String(thresholdPct) + '%' + (failed > 0 ? ' - ' + String(failed) + ' failed' : '')),
        ),
        h(Hint, null, 'Seats vote independently on the current revision; the tally appears once the round is complete.'),
      )
    }
    return h('div', { className: 'dshCouncilTally' },
      h('div', { className: 'dshCouncilTallyRow' },
        h(RoomHeading, null, 'Weighted vote'),
        h(Pill, { tone: statusTone(run && run.status) }, statusLabel(run && run.status)),
      ),
      h(Hint, null, 'No vote has been tallied yet. Seats vote independently on the current revision.'),
    )
  }
  const share = tallyShare(tally)
  const approved = tallyApproved(tally)
  const threshold = tallyThreshold(tally)
  const pct = Math.round(share * 100)
  return h('div', { className: 'dshCouncilTally' },
    h('div', { className: 'dshCouncilTallyRow' },
      h(RoomHeading, null, 'Weighted vote'),
      h(Pill, { tone: approved ? 'success' : 'warn' }, approved ? 'Approved' : 'Not approved'),
    ),
    h('div', { className: 'dshCouncilTallyRow' },
      h('span', { className: 'dshCouncilTallyFigure' }, tallyHead(tally)),
      h('span', { className: 'dshCouncilToolMeta' }, pct + '% approval · threshold ' + Math.round(threshold * 100) + '%'),
    ),
    h('div', { className: 'dshCouncilTallyBar', role: 'img', 'aria-label': pct + '% approval weight, threshold ' + Math.round(threshold * 100) + '%' },
      h('div', { className: 'dshCouncilTallyBarFill' + (approved ? '' : ' dshCouncilTallyBarFillRejected'), style: { width: pct + '%' } }),
      h('span', { className: 'dshCouncilTallyThreshold', style: { left: Math.round(threshold * 100) + '%' } }),
    ),
    h(Hint, null, (() => {
      const seats = run && run.council && Array.isArray(run.council.seats) ? run.council.seats : []
      const security = seats.find(seat => seat && seat.kind === 'security')
      const rule = security
        ? 'Regular seats weigh 1. The security seat weighs ' + String(security.weight || 2) + '. Missing, failed or invalid votes add no approval weight but stay in the denominator.'
        : 'Security seat disabled for this run: every seat weighs 1, and the seat count stays odd so the lock cannot tie 50/50. Missing, failed or invalid votes add no approval weight but stay in the denominator.'
      return rule
    })()),
  )
}

/* ------------------------------------------------------------------ *
 * Seat history: the native read-only subagent chat in the right sidebar.
 * ------------------------------------------------------------------ */

/** Build the native subagent chat resource address for one seat session. */
function seatChatAddress(session) {
  if (!session || typeof session.childSessionId !== 'string' || typeof session.parentSessionId !== 'string') return null
  const mode = session.mode === 'one-shot' || session.mode === 'unknown' ? session.mode : 'continuable'
  const query = new URLSearchParams({ parent: session.parentSessionId, mode })
  return 'dsh-resource://subagentchat/session/' + encodeURIComponent(session.childSessionId) + '?' + query.toString()
}

/**
 * Open the native subagent chat for a seat session.
 * @returns {{ ok: boolean, address: string | null, error?: string }}
 */
function openSeatChat(ctx, session) {
  const address = seatChatAddress(session)
  if (address === null) return { ok: false, address: null, error: 'This seat recorded no child session.' }
  const service = (typeof ctx.get === 'function' ? ctx.get('sidebarRight') : undefined) || ctx.sidebarRight
  if (service === undefined || service === null || typeof service.openResource !== 'function') {
    return { ok: false, address, error: 'The right sidebar is unavailable in this client, so the native chat cannot open.' }
  }
  try {
    service.openResource(address, { kind: 'subagentchat', preferNewPane: true })
    return { ok: true, address }
  } catch (error) {
    return { ok: false, address, error: error instanceof Error ? error.message : String(error) }
  }
}

/** The run's current round, or null when it has none yet. */
function currentRound(run) {
  return run && Number.isInteger(run.round) ? run.round : null
}

/**
 * The latest recorded session of a seat for one round (latest overall when the
 * round is unknown), so a retried attempt on the same round is the one shown.
 */
function latestSession(sessions, round) {
  const rows = Array.isArray(sessions) ? sessions.filter(session => session && typeof session === 'object') : []
  const forRound = round === null ? [] : rows.filter(session => session.round === round)
  if (forRound.length > 0) return forRound[forRound.length - 1]
  return rows.length > 0 ? rows[rows.length - 1] : null
}

/**
 * The seat's live current-round session, or null once it finished.
 * The host opens this record when the child activation starts and closes it in
 * place when the attempt settles, so `live === true` is the only liveness signal.
 */
function liveSessionFor(sessions, round) {
  if (round === null) return null
  const rows = Array.isArray(sessions) ? sessions : []
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const session = rows[index]
    if (session && session.live === true && session.round === round) return session
  }
  return null
}

/** Width of the native right sidebar (chat column), so the room stays visible beside it. */
function sidebarWidth() {
  const selectors = [
    '[class*="SidebarRight"]',
    '[data-dsh-sidebar-right]',
    '[class*="sidebarRight"]',
    '[class*="sidebarChat"]',
  ]
  try {
    for (const selector of selectors) {
      for (const root of document.querySelectorAll(selector)) {
        if (root === null || typeof root.getBoundingClientRect !== 'function') continue
        if (typeof root.closest === 'function' && root.closest('.dshCouncilRoom') !== null) continue
        const rect = root.getBoundingClientRect()
        if (rect.width > 120 && rect.width < window.innerWidth - 280) return Math.round(rect.width)
      }
    }
  } catch { /* measurement is best-effort */ }
  return 0
}

/* ------------------------------------------------------------------ *
 * Seat + desk cards
 * ------------------------------------------------------------------ */

function SeatCard({ seat, run, selected, onOpen }) {
  if (!seat || typeof seat !== 'object') return null
  const isSecurity = seat.kind === 'security'
  const weight = Number.isFinite(seat.weight) ? seat.weight : isSecurity ? 2 : 1
  const model = seat.model && typeof seat.model.display === 'string' ? seat.model.display : 'inherit'
  const tone = seatTone(seat)
  const verdict = seat.status === 'voted' && (seat.verdict === 'approve' || seat.verdict === 'reject')
    ? seat.verdict
    : null
  const verdictText = verdict === null ? null : verdictLabel(verdict)
  const findings = Number.isFinite(seat.findingsCount) && seat.findingsCount >= 0 ? seat.findingsCount : null
  const summarySnippet = typeof seat.summary === 'string' && seat.summary.trim() !== ''
    ? seat.summary.slice(0, 160)
    : ''
  const sessions = Array.isArray(seat.sessions) ? seat.sessions : []
  const rounds = sessions.length
  const liveRecord = liveSessionFor(sessions, currentRound(run))
  const isLive = liveRecord !== null
  const className = 'dshCouncilSeat'
    + (seat.status === 'voted' && verdict !== 'reject' ? ' dshCouncilSeatVoted' : '')
    + (seat.status === 'voted' && verdict === 'reject' ? ' dshCouncilSeatRejected' : '')
    + (seat.status === 'failed' ? ' dshCouncilSeatFailed' : '')
    + (isLive || seat.status === 'reviewing' ? ' dshCouncilSeatReviewing' : '')
  // The route that actually served the latest attempt (a fallback may differ
  // from the seat's primary model).
  const served = sessions.length > 0 && sessions[sessions.length - 1] && sessions[sessions.length - 1].route
  const servedLabel = served && typeof served === 'object'
    ? String(served.provider || '') + '/' + String(served.model || '')
    : ''
  const switched = sessions.some(session => session && (session.stopReason === 'timeout' || session.stopReason === 'error'))
  return h('button', {
    type: 'button',
    className,
    'aria-pressed': selected === true ? 'true' : 'false',
    title: seat.failedReason
      ? 'Seat failed: ' + String(seat.failedReason)
      : verdictText === null ? undefined
        : 'Seat voted: ' + verdictText + (summarySnippet === '' ? '' : ' - ' + summarySnippet),
    'aria-label': 'Seat ' + String(seat.index) + ', ' + String(seat.area || seat.role) + ', '
      + (verdictText === null ? statusLabel(seat.status) : verdictText)
      + (findings === null ? '' : ', ' + String(findings) + ' findings')
      + (isLive ? ', live transcript available' : '')
      + (seat.failedReason ? ': ' + String(seat.failedReason) : ''),
    onClick: () => onOpen(seat),
  },
    h('span', { className: 'dshCouncilSeatTop' },
      isSecurity ? Icon({ name: 'shield', size: 14 }) : Icon({ name: 'users', size: 14 }),
      h('span', { className: 'dshCouncilSeatName' }, isSecurity ? 'Security' : String(seat.area || seat.role || 'Reviewer')),
      h(Pill, { tone: verdict === null ? tone : verdict === 'approve' ? 'success' : 'danger' }, verdictText === null ? String(seat.status || 'idle') : verdictText),
      isLive ? h(Pill, { tone: 'accent' }, 'live') : null,
      h(Pill, { tone: isSecurity ? 'accent' : 'neutral' }, String(weight) + (weight === 1 ? ' vote' : ' votes')),
    ),
    h('span', { className: 'dshCouncilSeatModel', title: servedLabel !== '' ? servedLabel : model }, servedLabel !== '' ? servedLabel : model),
    switched ? h('span', { className: 'dshCouncilSeatTop' },
      h(Pill, { tone: 'warn' }, 'fallback'),
      seat.failedReason ? h('span', { className: 'dshCouncilSeatMeta' }, String(seat.failedReason)) : null,
    ) : null,
    h('span', { className: 'dshCouncilSeatMeta' },
      'Seat ' + String(seat.index) + ' · '
        + (isLive ? 'reviewing · live' : String(rounds) + (rounds === 1 ? ' session' : ' sessions'))
        + (isSecurity ? ' · security priority' : '')
        + (findings === null ? '' : ' - ' + String(findings) + ' findings')),
  )
}

function DeskCard({ kind, entry, run, onOpen }) {
  const isCompiler = kind === 'compiler'
  const title = isCompiler ? 'Compiler' : 'Worker'
  const status = entry && typeof entry.status === 'string' ? entry.status : 'idle'
  const sessions = entry && Array.isArray(entry.sessions) ? entry.sessions.length : 0
  let preview = ''
  if (isCompiler) preview = entry && typeof entry.outputPreview === 'string' ? entry.outputPreview : ''
  else preview = entry && typeof entry.changeSummary === 'string' ? entry.changeSummary : ''
  const findings = isCompiler && entry && Number.isFinite(entry.findingCount) ? entry.findingCount : null
  return h('button', { type: 'button', className: 'dshCouncilDesk', onClick: () => onOpen(kind, entry), 'aria-label': title + ' desk, ' + status },
    h('span', { className: 'dshCouncilDeskTitle' }, Icon({ name: 'desk', size: 14 }), title, h(Pill, { tone: status === 'done' ? 'success' : 'neutral' }, status)),
    h('span', { className: 'dshCouncilSeatMeta' },
      String(sessions) + (sessions === 1 ? ' session' : ' sessions') + (findings === null ? '' : ' · ' + String(findings) + ' findings')),
    preview ? h('span', { className: 'dshCouncilDeskBody' }, preview) : h('span', { className: 'dshCouncilDeskBody' }, isCompiler ? 'Findings move here when a round falls short.' : 'The worker revises only after the compiler posts a brief.'),
  )
}

/* ------------------------------------------------------------------ *
 * Round-by-round votes + timeline
 * ------------------------------------------------------------------ */

function RoundTable({ run }) {
  const rounds = Array.isArray(run && run.voteRounds) ? run.voteRounds : []
  if (rounds.length === 0) return h(Hint, null, 'No vote rounds yet.')
  return h('div', { className: 'dshCouncilRounds' },
    rounds.map(round => {
      const tally = round && round.tally ? round.tally : null
      const approved = tallyApproved(tally)
      return h('div', { key: String(round && round.round), className: 'dshCouncilRoundRow' },
        h('span', { className: 'dshCouncilRoundLabel' }, 'R' + String(round && round.round)),
        h(Pill, { tone: approved ? 'success' : 'warn' }, approved ? 'Approved' : 'Changes requested'),
        h('span', null, tallyHead(tally) + ' weight (' + Math.round(tallyShare(tally) * 100) + '%)'),
        h('span', { className: 'dshCouncilToolMeta' }, String(round && round.revisionId) + ' · ' + String(Array.isArray(round && round.votes) ? round.votes.length : 0) + ' votes'),
      )
    }),
  )
}

function TimelineList({ run }) {
  const events = Array.isArray(run && run.timeline) ? run.timeline.slice(-40) : []
  if (events.length === 0) return h(Hint, null, 'No run events yet.')
  return h('ul', { className: 'dshCouncilTimeline', 'aria-label': 'Run timeline' },
    events.map(event => h('li', { key: String(event && event.seq), className: 'dshCouncilTimelineRow' },
      h('span', { className: 'dshCouncilTimelineTime' }, formatTime(event && event.at)),
      h('span', { className: 'dshCouncilTimelinePhase' }, phaseLabel(event && event.phase)),
      h('span', null, String(event && event.message ? event.message : '')),
    )),
  )
}

/* ------------------------------------------------------------------ *
 * Seat history panel (inside the room, beside the courtroom)
 * ------------------------------------------------------------------ */

/** One finding row inside the seat vote block. */
function voteFindingRow(finding, index) {
  const text = key => (typeof finding[key] === 'string' && finding[key] !== '' ? String(finding[key]) : '')
  const severity = text('severity')
  const location = text('location')
  const tone = severity === 'high' || severity === 'critical' ? 'danger' : severity === 'medium' ? 'warn' : 'neutral'
  const meta = (label, value) => (value === '' ? null : h('span', { className: 'dshCouncilSeatMeta' }, label + ': ' + value))
  const key = typeof finding.id === 'string' && finding.id !== '' ? finding.id : 'finding-' + String(index)
  return h('li', { key, className: 'dshCouncilVoteFinding' },
    h('span', { className: 'dshCouncilVoteFindingHead' },
      severity !== '' ? h(Pill, { tone }, severity) : null,
      location !== '' ? h('span', { className: 'dshCouncilVoteFindingLocation' }, location) : null,
    ),
    meta('Condition', text('condition')),
    meta('Impact', text('impact')),
    meta('Evidence', text('evidence')),
  )
}

/** Vote rationale for the selected seat: live seat fields first, then the round record. */
function SeatVoteBlock({ seat, run, round }) {
  if (!seat || seat.kind === 'desk') return null
  const roundNumber = Number.isInteger(round) ? round : currentRound(run)
  const roundRecord = run && Array.isArray(run.voteRounds)
    ? [...run.voteRounds].reverse().find(record => record && record.round === roundNumber) || null
    : null
  const roundVote = roundRecord && Array.isArray(roundRecord.votes)
    ? roundRecord.votes.find(vote => vote && vote.seatId === seat.seatId) || null
    : null
  const roundFindings = roundRecord && Array.isArray(roundRecord.findings)
    ? roundRecord.findings.filter(finding => finding && finding.seatId === seat.seatId)
    : []
  const liveSummary = typeof seat.summary === 'string' && seat.summary.trim() !== '' ? seat.summary : ''
  const liveFindings = Array.isArray(seat.findings)
    ? seat.findings.filter(finding => finding && typeof finding === 'object')
    : []
  const verdict = seat.verdict === 'approve' || seat.verdict === 'reject'
    ? seat.verdict
    : roundVote && (roundVote.verdict === 'approve' || roundVote.verdict === 'reject') ? roundVote.verdict : null
  const summary = liveSummary !== ''
    ? liveSummary
    : roundVote && typeof roundVote.summary === 'string' ? roundVote.summary : ''
  const findings = liveFindings.length > 0 ? liveFindings : roundFindings
  const voted = seat.status === 'voted'
  if (!voted && verdict === null && summary === '' && findings.length === 0) return null
  return h('div', { className: 'dshCouncilVote', role: 'group', 'aria-label': 'Seat vote' },
    h('div', { className: 'dshCouncilSeatTop' },
      h('span', { className: 'dshCouncilSeatName' }, 'Vote'),
      verdict !== null ? h(Pill, { tone: verdict === 'approve' ? 'success' : 'danger' }, verdictLabel(verdict)) : null,
    ),
    summary !== '' ? h('p', { className: 'dshCouncilVoteSummary' }, summary) : null,
    findings.length > 0 ? h('ul', { className: 'dshCouncilVoteFindings' }, findings.map(voteFindingRow)) : null,
    voted && summary === '' && findings.length === 0
      ? h(Hint, null, 'No rationale supplied by this seat.')
      : null,
  )
}

function HistoryPanel({ ctx, run, seat, onSelectSeat, round, onSelectRound }) {
  const seats = Array.isArray(run && run.seats) ? run.seats : []
  const sessions = seat && Array.isArray(seat.sessions) ? seat.sessions : []
  // One chip per round even when a round was retried (several records share it).
  const rounds = [...new Set(sessions.map(session => session.round).filter(roundNumber => Number.isInteger(roundNumber)))]
  // The latest attempt of the selected round (a retried round has several
  // records); the last one is the one the reviewer actually answered with.
  const active = latestSession(sessions, Number.isInteger(round) ? round : currentRound(run))
  const activeLive = active !== null && active.live === true
  const address = seatChatAddress(active)
  const [notice, setNotice] = React.useState('')
  const isDesk = seat && (seat.kind === 'desk')
  return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
    h('div', { className: 'dshCouncilSeatTop' },
      h('span', { className: 'dshCouncilSeatName' }, isDesk ? (seat.deskKind === 'compiler' ? 'Compiler desk' : 'Worker desk') : 'Seat ' + String(seat.index) + ' · ' + String(seat.area || seat.role || 'leader')),
      activeLive ? h(Pill, { tone: 'accent' }, 'live') : null,
      seat && seat.model && seat.model.display ? h(Pill, null, seat.model.display) : null,
    ),
    h('div', { className: 'dshCouncilHistoryRound', role: 'group', 'aria-label': 'Round of this seat' },
      rounds.map(roundNumber => h('button', {
        key: String(roundNumber),
        type: 'button',
        className: 'dshCouncilRunChip' + (roundNumber === (active && active.round) ? ' dshCouncilRunChipActive' : ''),
        'aria-pressed': roundNumber === (active && active.round) ? 'true' : 'false',
        onClick: () => onSelectRound(roundNumber),
      }, 'Round ' + String(roundNumber))),
      rounds.length === 0 ? h('span', { className: 'dshCouncilToolMeta' }, 'No child session recorded yet.') : null,
    ),
    h(SeatVoteBlock, { seat, run, round }),
    active === null
      ? h('div', { className: 'dshCouncilHistoryEmpty' },
        Icon({ name: 'users', size: 18 }),
        h('span', null, 'This seat has no session for this round yet. The transcript appears once DSH activates the child.'),
      )
      : active.available === false
        ? h('div', { className: 'dshCouncilHistoryEmpty' },
          Icon({ name: 'users', size: 18 }),
          h('span', null, 'Session history is unavailable — DSH no longer retains ' + String(active.childSessionId) + '.'),
        )
        : h('div', { className: 'dshCouncilHistoryEmpty' },
          h('button', {
            type: 'button',
            className: 'dshCouncilButton dshCouncilButtonPrimary',
            onClick: () => {
              const result = openSeatChat(ctx, active)
              setNotice(result.ok
                ? 'Opened the native read-only chat in the right sidebar.'
                : 'Could not open the native chat: ' + String(result.error || 'unknown reason'))
            },
          }, 'Open chat in side panel'),
          h('span', null, activeLive
            ? 'This reviewer is still working — the native DSH subagent viewer opens read-only in the right sidebar and follows the live transcript. Round ' + String(active.round) + ' is reviewing ' + String(active.revisionId) + '.'
            : 'The native DSH subagent viewer opens read-only in the right sidebar, so the room stays visible. Round ' + String(active.round) + ' reviewed ' + String(active.revisionId) + '.'),
          notice ? h('span', { role: 'status' }, notice) : null,
          h('span', { className: 'dshCouncilToolMeta' }, 'Child session ' + String(active.childSessionId)),
        ),
    h('div', { style: { borderTop: '1px solid var(--dsw-alias-border-l2)', paddingTop: '8px' } },
      h('div', { className: 'dshCouncilSeatMeta' }, 'Open another seat'),
      h('div', { className: 'dshCouncilRunPicker' },
        seats.map(entry => h('button', {
          key: String(entry.seatId),
          type: 'button',
          className: 'dshCouncilRunChip' + (entry.seatId === seat.seatId ? ' dshCouncilRunChipActive' : ''),
          onClick: () => onSelectSeat(entry.seatId),
        }, String(entry.kind === 'security' ? 'Security' : entry.area || entry.role))),
      ),
    ),
  )
}

/* ------------------------------------------------------------------ *
 * Narrow-screen keyboard list view
 * ------------------------------------------------------------------ */

function NarrowList({ run, onSeat, onDesk }) {
  const seats = Array.isArray(run && run.seats) ? run.seats : []
  const rows = seats.map(seat => ({ kind: 'seat', id: seat.seatId, seat }))
  rows.push({ kind: 'desk', id: 'compiler', deskKind: 'compiler' })
  rows.push({ kind: 'desk', id: 'worker', deskKind: 'worker' })
  const [focusIndex, setFocusIndex] = React.useState(0)
  const onKeyDown = event => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowRight') {
      event.preventDefault()
      setFocusIndex(index => Math.min(rows.length - 1, index + 1))
    } else if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') {
      event.preventDefault()
      setFocusIndex(index => Math.max(0, index - 1))
    } else if (event.key === 'Home') {
      event.preventDefault()
      setFocusIndex(0)
    } else if (event.key === 'End') {
      event.preventDefault()
      setFocusIndex(rows.length - 1)
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      const row = rows[focusIndex]
      if (row === undefined) return
      if (row.kind === 'seat') onSeat(row.seat)
      else onDesk(row.deskKind, run && run[row.deskKind])
    }
  }
  return h('div', { className: 'dshCouncilList', role: 'list', 'aria-label': 'Courtroom seats and desks', tabIndex: 0, onKeyDown },
    rows.map((row, index) => h('button', {
      key: row.id,
      type: 'button',
      role: 'listitem',
      tabIndex: index === focusIndex ? 0 : -1,
      className: 'dshCouncilListRow' + (index === focusIndex ? ' dshCouncilRunChipActive' : ''),
      onFocus: () => setFocusIndex(index),
      onClick: () => {
        if (row.kind === 'seat') onSeat(row.seat)
        else onDesk(row.deskKind, run && run[row.deskKind])
      },
    },
      row.kind === 'seat'
        ? [
          h(Pill, { key: 'w', tone: row.seat.kind === 'security' ? 'accent' : 'neutral' }, String(row.seat.weight || 1) + 'v'),
          h('span', { key: 'n' }, row.seat.kind === 'security' ? 'Security' : String(row.seat.area || row.seat.role)),
          h(Pill, { key: 's', tone: seatTone(row.seat) }, String(row.seat.status || 'idle')),
          h('span', { key: 'm', className: 'dshCouncilToolMeta' }, row.seat.model && row.seat.model.display ? row.seat.model.display : ''),
        ]
        : [
          h(Pill, { key: 'w' }, 'desk'),
          h('span', { key: 'n' }, row.deskKind === 'compiler' ? 'Compiler' : 'Worker'),
          h('span', { key: 's', className: 'dshCouncilToolMeta' }, String((run && run[row.deskKind] && run[row.deskKind].status) || 'idle')),
        ],
    )),
  )
}

/* ------------------------------------------------------------------ *
 * The room modal
 * ------------------------------------------------------------------ */

/** Module context captured at registration (needed by the header host). */
let clientContext = null

/**
 * Full-viewport overlay for the room: portals above the conversation so the
 * courtroom is never clipped by the session header, and closes on Escape.
 * Falls back to an inline overlay when react-dom is unavailable.
 */
function RoomFrame(props) {
  React.useEffect(() => {
    const onKey = event => { if (event.key === 'Escape') props.onClose() }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [props.onClose])
  if (createPortal !== null && typeof document !== 'undefined') return createPortal(props.children, document.body)
  return props.children
}

function CouncilRoomModal({ ctx, sessionId, runId }) {
  const [selectedRunId, setSelectedRunId] = React.useState(runId || null)
  const [sideWidth, setSideWidth] = React.useState(0)
  const [selected, setSelected] = React.useState(null) // { kind:'seat'|'desk', seatId?, deskKind? }
  const [round, setRound] = React.useState(0)
  const [announcement, setAnnouncement] = React.useState('')
  const [cancelling, setCancelling] = React.useState(false)
  const [revisionExpanded, setRevisionExpanded] = React.useState(false)
  const [leadExpanded, setLeadExpanded] = React.useState(false)
  const narrow = useMediaQuery('(max-width: 1100px)')

  // The tool row opens the room a few hundred ms before the host persists the
  // run document, so the list is polled until the run appears (and afterwards,
  // so finished runs from other tabs show up too).
  const runs = usePolling(() => fetchRuns(sessionId || null), { ms: 1500, enabled: true, deps: [sessionId] })
  const runList = runs.status === 'ready' && runs.value ? runs.value : []
  const configPoll = usePolling(() => api('/config'), { ms: 15000, enabled: true, deps: [] })
  const maxConcurrent = configPoll.status === 'ready' && configPoll.value !== null && Number.isInteger(configPoll.value.maxConcurrentCouncils)
    ? configPoll.value.maxConcurrentCouncils
    : null
  // Live-council telemetry for the header: background runs count toward the cap,
  // and any non-terminal run counts as active.
  const activeCouncils = runList.filter(row => row && row.status !== undefined && !isTerminal(row.status)).length
  const effectiveRunId = selectedRunId || (runList.length > 0 ? runList[0].runId : null)

  const [terminal, setTerminal] = React.useState(false)
  const detail = usePolling(
    () => effectiveRunId === null ? Promise.resolve(null) : fetchRun(effectiveRunId),
    { ms: 2000, enabled: effectiveRunId !== null && terminal === false, deps: [effectiveRunId] },
  )
  const run = detail.status === 'ready' && detail.value ? detail.value : null
  const live = runLive(run)
  React.useEffect(() => {
    setTerminal(false)
  }, [effectiveRunId])
  React.useEffect(() => {
    setTerminal(effectiveRunId !== null && isTerminal(run && run.status))
  }, [effectiveRunId, run && run.status])

  // Announce real phase changes only (timeline-driven), never a timer.
  const lastSeq = run && Number.isFinite(run.seq) ? run.seq : 0
  const lastEvent = run && Array.isArray(run.timeline) && run.timeline.length > 0 ? run.timeline[run.timeline.length - 1] : null
  React.useEffect(() => {
    if (lastEvent === null) return
    setAnnouncement(phaseLabel(lastEvent.phase) + (lastEvent.message ? ': ' + String(lastEvent.message) : ''))
  }, [lastSeq, lastEvent === null ? null : lastEvent.phase])

  // Opening a seat's chat must leave the courtroom visible beside the native
  // sidebar. The sidebar can open later (the "Open chat in side panel" button)
  // and can be resized, so keep measuring while a seat/desk is selected.
  React.useEffect(() => {
    if (selected === null) { setSideWidth(0); return undefined }
    let cancelled = false
    const measure = () => {
      if (cancelled) return
      const width = sidebarWidth()
      setSideWidth(current => (current === width ? current : width))
    }
    measure()
    const timer = setInterval(measure, 500)
    return () => { cancelled = true; clearInterval(timer) }
  }, [selected])

  const leadPlanText = String(
    (run && run.plan && (run.plan.details !== undefined ? run.plan.details : run.plan.goal)) || '',
  )
  const revisionText = String(
    (run && (run.revision && run.revision.body !== undefined ? run.revision.body : run.proposal)) || '',
  )
  // A new revision starts collapsed; the full text is always one click away.
  React.useEffect(() => {
    setRevisionExpanded(false)
    setLeadExpanded(false)
  }, [run && run.revision && run.revision.id, effectiveRunId])
  const seats = run && Array.isArray(run.seats) ? run.seats : []
  const selectedSeat = selected && selected.kind === 'seat'
    ? seats.find(seat => seat.seatId === selected.seatId) || null
    : null
  const deskKind = selected && selected.kind === 'desk' ? selected.deskKind : null
  const deskEntry = deskKind !== null && run && run[deskKind] ? run[deskKind] : null

  // A live seat opens the native transcript as soon as it is selected, once per
  // child session: the 2s run poll re-renders this modal, and the ref guard keeps
  // that from reopening the same chat. Finished seats keep the explicit two-step
  // flow (panel, then "Open chat in side panel") and are never auto-opened.
  const autoOpenedChat = React.useRef(null)
  const liveSeatSession = selectedSeat === null
    ? null
    : liveSessionFor(Array.isArray(selectedSeat.sessions) ? selectedSeat.sessions : [], currentRound(run))
  const liveChildSessionId = liveSeatSession && typeof liveSeatSession.childSessionId === 'string'
    ? liveSeatSession.childSessionId
    : null
  React.useEffect(() => {
    if (liveChildSessionId === null || liveSeatSession === null) return
    if (autoOpenedChat.current === liveChildSessionId) return
    autoOpenedChat.current = liveChildSessionId
    openSeatChat(ctx, liveSeatSession)
  }, [liveChildSessionId, liveSeatSession])

  const openSeat = seat => {
    const sessions = Array.isArray(seat.sessions) ? seat.sessions : []
    const latest = sessions.length > 0 ? sessions[sessions.length - 1].round : 0
    setRound(Number.isInteger(latest) ? latest : 0)
    setSelected({ kind: 'seat', seatId: seat.seatId })
  }
  const openDesk = kind => {
    const entry = run && run[kind]
    const sessions = entry && Array.isArray(entry.sessions) ? entry.sessions : []
    setRound(sessions.length > 0 ? sessions[sessions.length - 1].round : 0)
    setSelected({ kind: 'desk', deskKind: kind })
  }

  const historySelection = selectedSeat !== null
    ? selectedSeat
    : deskKind === null ? null : {
      kind: 'desk', deskKind,
      sessions: deskEntry && Array.isArray(deskEntry.sessions) ? deskEntry.sessions : [],
      model: deskEntry && deskEntry.model ? deskEntry.model : null,
      seatId: 'desk-' + deskKind,
      index: 0, area: deskKind, role: deskKind,
    }

  // Cancel a live run through the plugin route; the run persists a cancelled report.
  const cancelRun = () => {
    if (effectiveRunId === null || cancelling) return
    setCancelling(true)
    api('/cancel', { method: 'POST', body: { runId: effectiveRunId } })
      .then(() => { setAnnouncement('Cancellation requested.') })
      .catch(error => { setAnnouncement('Cancel failed: ' + (error instanceof Error ? error.message : String(error))) })
      .finally(() => { setCancelling(false); detail.reload() })
  }

  const roundRecord = run && Array.isArray(run.voteRounds)
    ? [...run.voteRounds].reverse().find(record => record && record.round === run.round) || null
    : null
  const tally = roundRecord && roundRecord.tally ? roundRecord.tally : (run ? (lastVoteRound(run) || {}).tally : null)

  return h(RoomFrame, { onClose: closeRoom },
    h('div', { className: 'dshCouncilRoom', style: { right: sideWidth > 0 ? sideWidth + 'px' : '0px' }, role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Council Room' },
      h('div', { className: 'dshCouncilRoomHead' },
        h('div', { className: 'dshCouncilRoomHeadMain' },
          Icon({ name: 'gavel', size: 18 }),
          h('h2', { className: 'dshCouncilRoomTitle' }, run ? String(run.title || run.runId) : 'Council Room'),
          run ? h(Pill, { tone: statusTone(run.status) }, statusLabel(run.status)) : null,
          run && Number.isInteger(run.round) ? h(Pill, null, 'Round ' + String(run.round) + '/' + roundsLabel(run)) : null,
          live ? h(Pill, { tone: 'accent' }, 'Live') : null,
          run && run.background === true ? h(Pill, { tone: 'warn' }, 'background') : null,
          run && typeof run.completionDeliveryError === 'string' && run.completionDeliveryError !== ''
            ? h(Pill, { tone: 'danger', title: run.completionDeliveryError }, 'completion not delivered')
            : null,
          run && run.mode ? h(Pill, null, String(run.mode) + ' review') : null,
          activeCouncils !== null && maxConcurrent !== null
            ? h(Pill, { tone: 'neutral', title: 'Active councils in this chat / configured maximum' },
              String(activeCouncils) + '/' + String(maxConcurrent) + ' active')
            : null,
        ),
        h('div', { className: 'dshCouncilRoomActions' },
          h('span', { className: 'dshCouncilAnnounce', ...ARIA_LIVE }, announcement),
          live
            ? h('button', {
              type: 'button',
              className: 'dshCouncilButton',
              disabled: cancelling,
              onClick: cancelRun,
            }, cancelling ? 'Cancelling…' : 'Cancel run')
            : null,
          h('button', { type: 'button', className: 'dshCouncilButton', onClick: () => { runs.reload(); detail.reload() } }, 'Refresh'),
          h(Button, { variant: 'ghost', onClick: closeRoom, 'aria-label': 'Close Council Room', children: '✕' }),
        ),
      ),
      runs.status === 'error'
        ? h('div', { className: 'dshCouncilEmpty' },
          h('span', { role: 'alert' }, 'Could not load council runs: ' + String(runs.error && runs.error.message || runs.error)),
          h(Button, { onClick: runs.reload, children: 'Retry' }))
        : effectiveRunId === null
          ? h('div', { className: 'dshCouncilEmpty' },
            Icon({ name: 'gavel', size: 22 }),
            h('span', null, runs.status === 'loading' ? 'Loading runs…' : 'No council run has been recorded for this session yet.'),
            h(Hint, null, 'Run the `council_review` tool in this chat, then reopen the Council Room.'))
          : detail.status === 'error' && run === null
            ? h('div', { className: 'dshCouncilEmpty' },
              h('span', { role: 'alert' }, 'Could not load run ' + String(effectiveRunId) + ': ' + String(detail.error && detail.error.message || detail.error)),
              h(Button, { onClick: detail.reload, children: 'Retry' }))
            : h('div', { className: 'dshCouncilRoomBody' },
              h('div', { className: 'dshCouncilMain' },
                h(Button, {
                  variant: 'ghost',
                  onClick: () => { setSelectedRunId(null); setSelected(null) },
                  children: '← All runs',
                }),
                h('div', { className: 'dshCouncilRunPicker' },
                  runList.map(row => h('button', {
                    key: String(row.runId),
                    type: 'button',
                    className: 'dshCouncilRunChip' + (row.runId === effectiveRunId ? ' dshCouncilRunChipActive' : ''),
                    onClick: () => { setSelectedRunId(row.runId); setSelected(null) },
                    title: String(row.title || row.runId),
                  }, String(row.status === 'approved' ? '✓ ' : '') + formatTime(row.createdAt))),
                ),
                // Bench: the lead plans, never votes.
                h('div', { className: 'dshCouncilBench' },
                  h('span', { className: 'dshCouncilBenchIcon' }, Icon({ name: 'gavel', size: 18 })),
                  h('div', { className: 'dshCouncilBenchText', style: { flex: '1 1 auto' } },
                    h('span', { className: 'dshCouncilBenchTitle' }, 'Lead at the bench'),
                    h('span', { className: 'dshCouncilBenchSub' },
                      run && run.models && run.models.lead ? run.models.lead.display : 'inherit'),
                    h('p', {
                      className: 'dshCouncilBenchPlan '
                        + (leadExpanded ? 'dshCouncilBenchPlanExpanded' : 'dshCouncilBenchPlanCollapsed'),
                    }, leadPlanText || 'scope and council selection'),
                    leadPlanText !== ''
                      ? h('button', {
                        type: 'button',
                        className: 'dshCouncilButton dshCouncilBenchToggle',
                        'aria-expanded': leadExpanded ? 'true' : 'false',
                        onClick: () => setLeadExpanded(value => !value),
                      }, leadExpanded
                        ? 'Collapse lead plan'
                        : 'Show full lead plan (' + String(leadPlanText.split('\n').length) + ' lines)')
                      : null,
                  ),
                  h(Pill, null, 'No vote'),
                ),
                // Proposal / diff at the center.
                h('div', { className: 'dshCouncilProposal' },
                  h('div', { className: 'dshCouncilProposalHead' },
                    Icon({ name: 'ballot', size: 15 }),
                    h('h3', { className: 'dshCouncilProposalTitle' }, run && run.revision ? String(run.revision.label || run.revision.id) : 'Current revision'),
                    run && run.revision ? h(Pill, null, String(run.revision.id)) : null,
                    run && run.revision ? h(Pill, { tone: 'neutral' }, String(run.revision.kind || run.mode) + ' · ' + String(run.revision.target || 'proposal')) : null,
                    run && typeof run.directory === 'string' && run.directory !== ''
                      ? h('span', { className: 'dshCouncilToolMeta', title: run.directory }, 'dir: ' + String(run.directory).split(/[\\/]/u).slice(-2).join('/'))
                      : null,
                    run && run.revision && Number.isFinite(run.revision.length) ? h('span', { className: 'dshCouncilToolMeta' }, String(run.revision.length) + ' chars') : null,
                  ),
                  h('p', {
                    className: 'dshCouncilProposalBody '
                      + (revisionExpanded ? 'dshCouncilProposalBodyExpanded' : 'dshCouncilProposalBodyCollapsed'),
                  },
                    revisionText || 'No revision body recorded.'),
                  revisionText !== ''
                    ? h('button', {
                      type: 'button',
                      className: 'dshCouncilButton dshCouncilProposalToggle',
                      'aria-expanded': revisionExpanded ? 'true' : 'false',
                      onClick: () => setRevisionExpanded(value => !value),
                    }, revisionExpanded
                      ? 'Collapse revision'
                      : 'Show full revision (' + String(revisionText.split('\n').length) + ' lines, ' + String(revisionText.length) + ' chars)')
                    : null,
                ),
                // The council: one seat per lead-selected reviewer, fixed across rounds.
                h('div', null,
                  h(RoomHeading, null, 'Council · ' + String(run && run.council ? run.council.size : seats.length) + ' seats · ' + String(run && run.council ? run.council.totalWeight : 0) + ' voting weight'),
                  narrow
                    ? h(NarrowList, { run, onSeat: openSeat, onDesk: openDesk })
                    : h('div', { className: 'dshCouncilSeats', style: { '--dsh-council-cols': seats.length <= 3 ? '3' : '2' } },
                      seats.map(seat => h(SeatCard, {
                        key: seat.seatId,
                        seat,
                        run,
                        selected: selected !== null && selected.kind === 'seat' && selected.seatId === seat.seatId,
                        onOpen: openSeat,
                      })),
                    ),
                ),
                // Compiler + worker desks.
                h('div', null,
                  h(RoomHeading, null, 'Desks'),
                  h('div', { className: 'dshCouncilDesks' },
                    h(DeskCard, { kind: 'compiler', entry: run && run.compiler, run, onOpen: openDesk }),
                    h(DeskCard, { kind: 'worker', entry: run && run.worker, run, onOpen: openDesk }),
                  ),
                ),
                h(TallyPanel, { tally, run }),
                h('div', null, h(RoomHeading, null, 'Rounds'), h(RoundTable, { run })),
                h('div', null, h(RoomHeading, null, 'Events'), h(TimelineList, { run })),
                run && typeof run.report === 'string' && run.report !== ''
                  ? h('div', null, h(RoomHeading, null, 'Report'), h('pre', { className: 'dshCouncilReport' }, run.report))
                  : null,
              ),
              // Side panel: seat history (native chat) while the courtroom stays put.
              h('aside', { className: 'dshCouncilSide', 'aria-label': 'Seat history' },
                historySelection === null
                  ? h('div', { className: 'dshCouncilHistoryEmpty' },
                    Icon({ name: 'users', size: 18 }),
                    h('span', null, 'Select a seat or desk to inspect its actual DSH chat history.'),
                    h(Hint, null, 'The viewer is read-only and opens in the native right sidebar beside this room.'))
                  : h(HistoryPanel, {
                    ctx,
                    run,
                    seat: historySelection,
                    round,
                    onSelectRound: setRound,
                    onSelectSeat: seatId => {
                      const nextSeat = seats.find(entry => entry.seatId === seatId)
                      const nextSessions = nextSeat && Array.isArray(nextSeat.sessions) ? nextSeat.sessions : []
                      setRound(nextSessions.length > 0 ? nextSessions[nextSessions.length - 1].round : 0)
                      setSelected({ kind: 'seat', seatId })
                    },
                  })),
            ),
    ),
  )
}

/* ------------------------------------------------------------------ *
 * Tool row + header host
 * ------------------------------------------------------------------ */

function CouncilReviewRow({ phase, block, sessionId, openRoomForSession }) {
  const opened = React.useRef(false)
  // 'start' is only the live call (history renders as 'result'), so this opens
  // the room exactly once per run and never for old transcripts.
  React.useEffect(() => {
    if (phase !== 'start' || opened.current || typeof sessionId !== 'string') return
    opened.current = true
    openRoom({ sessionId })
  }, [phase, sessionId])
  const proposal = block && block.args && typeof block.args.text === 'function'
    ? String(block.args.text('proposal') || '')
    : ''
  const status = phase === 'result'
    ? (block && block.isError ? 'blocked' : 'done')
    : 'running'
  // A background call returns while the run is still going: read the flag from
  // the call args when present and show a background pill instead of "in council".
  const argsBackground = block && block.args && typeof block.args.background === 'boolean' ? block.args.background : null
  const resultBackground = phase === 'result' && block && block.value && typeof block.value === 'object' && block.value.background === true
  const isBackground = argsBackground === true || resultBackground === true
  const [summary, setSummary] = React.useState(null)
  React.useEffect(() => {
    let live = true
    if (phase !== 'result' || typeof sessionId !== 'string') return undefined
    fetchRuns(sessionId)
      .then(rows => { if (live && rows.length > 0) setSummary(rows[0]) })
      .catch(() => { /* the row still offers the room; failures surface there */ })
    return () => { live = false }
  }, [phase, sessionId])
  return h('div', { className: 'dshCouncilToolRow' },
    Icon({ name: 'gavel', size: 15 }),
    h('span', { className: 'dshCouncilToolSummary', title: proposal }, proposal.slice(0, 90) || 'Council review'),
    h(Pill, { tone: status === 'blocked' ? 'danger' : status === 'done' ? 'success' : 'accent' },
      status === 'done' ? (isBackground ? 'finished (background)' : 'finished') : status === 'blocked' ? 'failed' : (isBackground ? 'background' : 'in council')),
    isBackground ? h(Pill, { tone: 'warn' }, 'bg') : null,
    summary
      ? h('span', { className: 'dshCouncilToolMeta' },
        statusLabel(summary.status) + ' · round ' + String(summary.round) + '/' + roundsLabel(summary)
        + ' · ' + String(summary.approvedWeight) + '/' + String(summary.totalWeight) + ' weight')
      : null,
    h(Button, {
      onClick: () => openRoomForSession(sessionId, summary ? summary.runId : null),
      children: 'Open Council Room',
    }),
  )
}

/** localStorage key for the newest council run the user has already seen. */
function lastSeenKey(sessionId) {
  return 'dsh-council-review:last-seen:' + String(sessionId || 'unknown')
}

/** Read the newest seen run timestamp for this session. */
function lastSeenAt(sessionId) {
  try { return Number(window.localStorage.getItem(lastSeenKey(sessionId)) || 0) || 0 } catch { return 0 }
}

/** Persist the newest seen run timestamp for this session. */
function markSeen(sessionId) {
  try { window.localStorage.setItem(lastSeenKey(sessionId), String(Date.now())) } catch { /* private mode */ }
}

function CouncilRoomHeaderButton({ sessionId }) {
  const channel = useRoomChannel()
  const open = channel.runId !== null || channel.sessionId !== null
  // A badge when a council run finished since the user last opened the room:
  // background runs produce no chat message, so this is the visible signal.
  const [hasNews, setHasNews] = React.useState(false)
  React.useEffect(() => {
    if (typeof sessionId !== 'string') return undefined
    let cancelled = false
    const read = () => {
      fetchRuns(sessionId)
        .then(rows => {
          if (cancelled) return
          const seen = lastSeenAt(sessionId)
          const finished = rows.some(row => isTerminal(row.status) && Date.parse(row.updatedAt || row.createdAt || '') > seen)
          setHasNews(finished)
        })
        .catch(() => { /* the room shows API errors itself */ })
    }
    read()
    const timer = setInterval(read, 5000)
    return () => { cancelled = true; clearInterval(timer) }
  }, [sessionId, open])
  if (open && typeof sessionId === 'string') { markSeen(sessionId) }
  if (!open) {
    return h(Button, {
      variant: 'ghost',
      onClick: () => { markSeen(sessionId); setHasNews(false); openRoom({ sessionId }) },
      'aria-haspopup': 'dialog',
      'aria-label': hasNews ? 'Open Council Room (a review finished)' : 'Open Council Room',
      title: hasNews ? 'A council review finished — open the room for the report' : 'Open the Council Room',
      children: [
        h('span', { key: 'icon', style: { display: 'inline-flex' } }, Icon({ name: 'gavel', size: 14 })),
        h('span', { key: 'label' }, 'Council Room'),
        hasNews ? h('span', { key: 'badge', className: 'dshCouncilRoomBadge', 'aria-hidden': 'true' }) : null,
      ],
    })
  }
  return h(CouncilRoomModal, {
    ctx: clientContext,
    sessionId: channel.sessionId || sessionId || null,
    runId: channel.runId,
  })
}

/* ------------------------------------------------------------------ *
 * Registration
 * ------------------------------------------------------------------ */

/**
 * Register the Council Room surfaces on the client context.
 * @param {object} ctx - client plugin context (slots + optional sidebarRight).
 */
function registerCouncilRoom(ctx) {
  clientContext = ctx

  ctx.slots.inject('tool.call.toolview', () => ctx.slots.register({
    name: 'tool.call.toolview',
    key: 'council_review',
    inject: sessionId => ({
      sessionId: sessionId,
      openRoomForSession: (targetSessionId, runId) => openRoom({
        sessionId: targetSessionId || sessionId || null,
        runId: runId || null,
      }),
    }),
  }, CouncilReviewRow))

  // The tool row streams live in the chat; open the room as soon as a real run
  // starts so the user sees the seats and votes without hunting for a button.
  ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({
    name: 'conversation.session.header.utilities',
    id: 'council-review-room-button',
    order: 60,
    inject: sessionId => ({ sessionId: sessionId }),
  }, CouncilRoomHeaderButton))
}
