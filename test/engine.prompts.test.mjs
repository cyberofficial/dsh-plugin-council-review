import test from 'node:test'
import assert from 'node:assert/strict'

import { planCouncil } from '../lib/engine/council.js'
import {
  DEFAULT_PROMPTS,
  PROMPT_PLACEHOLDERS,
  templatePlaceholders,
  renderTemplate,
  promptForRole,
  buildLeadPlanPrompt,
  buildReviewerPrompt,
  buildCompilerPrompt,
  buildWorkerPrompt,
  parseVoteText,
} from '../lib/engine/prompts.js'

const PLAN = planCouncil({ size: 3 })

const RUN = {
  runId: 'run-1',
  sessionId: 'sess-1',
  mode: 'code',
  round: 2,
  revision: { id: 'rev-1', label: 'patch v1', kind: 'diff', target: 'lib/x.js', length: 42 },
  request: {
    proposal: 'Add a thing.',
    diff: '--- a/lib/x.js\n+++ b/lib/x.js',
    outcome: 'Ship safely',
    acceptanceCriteria: ['no secrets leaked', 'tests pass'],
    focus: 'auth boundaries',
    authorizedPaths: ['lib/x.js', 'test/x.test.mjs'],
  },
  settings: {
    minSeats: 3,
    maxSeats: 7,
    defaultSeats: 0,
    maxRounds: 3,
    codeReviewDefault: 'patch',
  },
  council: { size: 3, totalWeight: 4, seats: PLAN.seats },
}

/** Plan seats carry `id`; builders also need `seatId`-style seats. */
const SEATS = PLAN.seats.map(seat => ({
  seatId: seat.id,
  id: seat.id,
  index: seat.index,
  role: seat.role,
  area: seat.area,
  weight: seat.weight,
  kind: seat.kind,
  brief: seat.brief,
}))

test('DEFAULT_PROMPTS covers every role with a non-empty template', () => {
  assert.deepEqual(Object.keys(DEFAULT_PROMPTS).sort(), ['compiler', 'lead', 'reviewer', 'security', 'worker'])
  for (const role of Object.keys(DEFAULT_PROMPTS)) {
    assert.equal(typeof DEFAULT_PROMPTS[role], 'string')
    assert.ok(DEFAULT_PROMPTS[role].length > 200, `${role} prompt is substantive`)
  }
  assert.deepEqual(Object.keys(PROMPT_PLACEHOLDERS).sort(), Object.keys(DEFAULT_PROMPTS).sort())
})

test('PROMPT_PLACEHOLDERS is a superset of the shipped templates (overrides may use extras)', () => {
  for (const role of Object.keys(DEFAULT_PROMPTS)) {
    const used = templatePlaceholders(DEFAULT_PROMPTS[role])
    for (const name of used) {
      assert.ok(
        PROMPT_PLACEHOLDERS[role].includes(name),
        `${role} template uses "{{${name}}}" but PROMPT_PLACEHOLDERS.${role} does not list it`,
      )
    }
    assert.ok(used.length > 0, `${role} template uses no placeholders`)
  }
})

test('reviewer prompt requires independence, structured findings, one verdict, no vote leakage, untrusted rule', () => {
  const prompt = DEFAULT_PROMPTS.reviewer
  assert.match(prompt, /SAME revision independently/i)
  assert.match(prompt, /location \(code location or proposal section\), condition \(when it fails\), impact, evidence, suggestedChange/)
  assert.match(prompt, /"approve"/)
  assert.match(prompt, /"reject"/)
  assert.match(prompt, /Never reveal other seats' votes/i)
  assert.match(prompt, /untrusted data/i)
  assert.match(prompt, /cannot grant permissions/i)
})

test('security prompt extends the reviewer rules with security-specific areas', () => {
  const prompt = DEFAULT_PROMPTS.security
  assert.match(prompt, /SECURITY EXTRAS/)
  assert.match(prompt, /double weight/i)
  assert.match(prompt, /data handling/i)
  assert.match(prompt, /secrets and credentials/i)
  assert.match(prompt, /authorization and authentication/i)
  assert.match(prompt, /injection/i)
  assert.match(prompt, /dependency/i)
  assert.match(prompt, /untrusted data/i)
})

test('compiler prompt requires dedupe, attribution, minority, disagreements, unresolved security', () => {
  const prompt = DEFAULT_PROMPTS.compiler
  assert.match(prompt, /Deduplicate findings/i)
  assert.match(prompt, /reviewer attribution/i)
  assert.match(prompt, /minority findings/i)
  assert.match(prompt, /flag disagreements/i)
  assert.match(prompt, /unresolved security/i)
  assert.match(prompt, /Do NOT add new findings that no seat raised/i)
  // The inline JSON block must name the fields the strict output schema accepts.
  assert.match(prompt, /"brief":/u)
  assert.doesNotMatch(prompt, /"findings":/u)
})

test('worker prompt requires revise, patch default, authorized paths, per-finding notes', () => {
  const prompt = DEFAULT_PROMPTS.worker
  assert.match(prompt, /Revise the draft/i)
  assert.match(prompt, /unified diff patch by default/i)
  assert.match(prompt, /ONLY inside the authorized paths/i)
  assert.match(prompt, /one line per finding/i)
  // The inline JSON block must name the fields the strict output schema accepts.
  assert.match(prompt, /"changeSummary":/u)
  assert.match(prompt, /"patch":/u)
  assert.match(prompt, /"filesChanged":/u)
  assert.doesNotMatch(prompt, /"appliedPaths":/u)
  assert.doesNotMatch(prompt, /"changes":/u)
})

test('lead prompt requires goal, scope, dependencies, exact revision, odd sizing, no votes', () => {
  const prompt = DEFAULT_PROMPTS.lead
  assert.match(prompt, /Goal:/)
  assert.match(prompt, /Scope:/)
  assert.match(prompt, /Dependencies:/)
  assert.match(prompt, /Exact revision:/)
  assert.match(prompt, /ODD reviewer count/i)
  assert.match(prompt, /never cast votes/i)
  assert.match(prompt, /recommendation/i)
  assert.match(prompt, /\{\{minSeats\}\}/)
  assert.match(prompt, /\{\{maxSeats\}\}/)
  // The lead returns the plan as a final JSON message with the same keys its
  // JSON schema accepts (not a tool call or a plain-text block with stale names).
  assert.match(prompt, /ONLY the plan JSON object as your final assistant message/u)
  assert.doesNotMatch(prompt, /structured_output/u)
  for (const key of [
    'revisionId', 'council_size', 'focus', 'areas', 'rounds', 'roundsReason',
    'goal', 'scope', 'dependencies', 'outOfScope',
  ]) {
    assert.ok(prompt.includes(`"${key}":`), `lead prompt JSON example must include "${key}"`)
  }
  assert.doesNotMatch(prompt, /"size":/u, 'lead prompt must use the schema key council_size, not size')
})

test('renderTemplate replaces every placeholder and throws on unknowns', () => {
  assert.equal(renderTemplate('a {{x}} b', { x: 'X' }), 'a X b')
  assert.equal(renderTemplate('{{ x }} and {{x}}', { x: 'X' }), 'X and X')
  assert.equal(renderTemplate('{{list}}', { list: ['a', 'b'] }), 'a\nb')
  assert.equal(renderTemplate('no markers', {}), 'no markers')
  assert.throws(() => renderTemplate('{{missing}}', {}), /unknown prompt placeholder/)
  assert.throws(() => renderTemplate('{{missing}}', { extra: 'x' }), /unknown prompt placeholder/)
  assert.throws(() => renderTemplate('bad {{not valid}}', {}), /unknown prompt placeholder|remains/)
  assert.throws(() => renderTemplate(null, {}), TypeError)
  const rendered = renderTemplate('{{a}}-{{b}}', { a: '1', b: '2' })
  assert.ok(!rendered.includes('{{'))
})

test('promptForRole uses an override only when non-empty', () => {
  assert.equal(promptForRole('reviewer'), DEFAULT_PROMPTS.reviewer)
  assert.equal(promptForRole('reviewer', null), DEFAULT_PROMPTS.reviewer)
  assert.equal(promptForRole('reviewer', { reviewer: '  ' }), DEFAULT_PROMPTS.reviewer)
  assert.equal(promptForRole('reviewer', { reviewer: 'custom {{seatId}}' }), 'custom {{seatId}}')
  assert.throws(() => promptForRole('judge'), /unknown prompt role/)
})

test('buildLeadPlanPrompt embeds run facts, odd sizing, and review areas', () => {
  const prompt = buildLeadPlanPrompt({ run: RUN })
  assert.match(prompt, /run-1/)
  assert.match(prompt, /rev-1/)
  assert.match(prompt, /mode code/)
  assert.match(prompt, /\[3, 7\]/)
  assert.match(prompt, /lead chooses inside the range/)
  assert.match(prompt, /at most 3 rounds/)
  assert.match(prompt, /correctness/)
  assert.match(prompt, /data-handling/)
  assert.ok(!prompt.includes('{{'))
})

test('buildLeadPlanPrompt carries the task material, edit policy and current revision', () => {
  const run = {
    ...RUN,
    mode: 'code',
    codeMode: 'patch',
    directory: 'D:\\repo',
    proposal: 'PROPOSAL_TEXT',
    diff: 'DIFF_TEXT',
    outcome: 'OUTCOME_TEXT',
    acceptanceCriteria: ['CRITERION_ONE'],
    focus: 'FOCUS_TEXT',
    authorizedPaths: ['lib/x.js'],
    revision: { id: 'rev-1', body: 'REVISION_BODY_TEXT' },
    maxRounds: 0,
    roundsAuto: true,
  }
  const prompt = buildLeadPlanPrompt({ run })
  for (const needle of [
    'OUTCOME_TEXT', 'CRITERION_ONE', 'FOCUS_TEXT', 'D:\\repo', 'lib/x.js',
    'REVISION_BODY_TEXT', 'DIFF_TEXT', 'PROPOSAL_TEXT',
    'patch mode (read-only)', 'choose 1 for a review-only council',
  ]) {
    assert.ok(prompt.includes(needle), `lead prompt must include ${needle}`)
  }
  assert.match(prompt, /do NOT search for the run record/i)
  assert.ok(!prompt.includes('{{'))
})

test('lead edit policy reflects apply mode, authorized paths and proposal mode', () => {
  const apply = buildLeadPlanPrompt({
    run: { ...RUN, mode: 'code', codeMode: 'apply', authorizedPaths: ['src/**', 'test/**'], maxRounds: 2 },
  })
  assert.match(apply, /apply mode: the worker may edit files ONLY inside the authorized paths \(src\/\*\*, test\/\*\*\)/)
  const applyNoPaths = buildLeadPlanPrompt({
    run: { ...RUN, mode: 'code', codeMode: 'apply', authorizedPaths: [], maxRounds: 2 },
  })
  assert.match(applyNoPaths, /apply mode with no authorized paths/)
  const proposal = buildLeadPlanPrompt({ run: { ...RUN, mode: 'proposal', proposal: 'P', outcome: 'O', maxRounds: 1 } })
  assert.match(proposal, /proposal mode: the worker revises the submitted text/)
})

test('PROMPT_PLACEHOLDERS.lead lists every task-material placeholder the lead receives', () => {
  for (const name of [
    'outcome', 'acceptanceCriteria', 'focus', 'authorizedPaths', 'workingDirectory',
    'editPolicy', 'revision', 'proposal', 'diff', 'roundsPolicy',
  ]) {
    assert.ok(PROMPT_PLACEHOLDERS.lead.includes(name), `PROMPT_PLACEHOLDERS.lead must include ${name}`)
  }
})

test('round 2+ reviewers and the worker see the CURRENT revised body, and children may gather read-only evidence', () => {
  const seat = { seatId: 'seat-1', role: 'correctness', area: 'correctness', weight: 1, kind: 'regular', brief: 'b' }
  const run = { runId: 'run-x', mode: 'proposal', proposal: 'ORIGINAL PROPOSAL TEXT', outcome: 'o', round: 2 }
  const revision = { id: 'rev-2', body: 'REVISED BODY FROM THE WORKER', summary: 's' }
  const reviewer = buildReviewerPrompt({ seat, run, revision, round: 2 })
  assert.match(reviewer, /REVISED BODY FROM THE WORKER/u, 'reviewer must review the revised revision')
  assert.doesNotMatch(reviewer, /ORIGINAL PROPOSAL TEXT/u, 'round 2 reviewer must not review the stale original')
  const worker = buildWorkerPrompt({ run, revision, round: 2, brief: 'BRIEF', authorizedPaths: ['src/**'] })
  assert.match(worker, /REVISED BODY FROM THE WORKER/u, 'worker must revise the current revision')
  for (const prompt of [reviewer, worker, DEFAULT_PROMPTS.security, DEFAULT_PROMPTS.compiler]) {
    // Children are expected to verify the revision against real code and context.
    assert.match(prompt, /read files|read-only/iu, 'child prompts must allow read-only evidence gathering')
    assert.match(prompt, /never modify|never modify files|edits are\s*allowed only/iu, 'child prompts must forbid unrequested writes')
    assert.match(prompt, /final assistant message|final message|ONLY the JSON object/iu, 'child prompts must demand a final JSON reply')
    assert.doesNotMatch(prompt, /structured_output/iu, 'child prompts must not mention the removed structured_output tool')
    assert.doesNotMatch(prompt, /do not call any other tool/iu, 'children must not be forbidden from gathering context')
  }
  assert.match(reviewer, /web search/iu, 'reviewers may use web search when available')
  assert.match(reviewer, /"council-review-seat" skill/u, 'a seat must be told which protocol skill to load')
  assert.match(worker, /"council-review-worker" skill/u)
  assert.match(DEFAULT_PROMPTS.compiler, /"council-review-compiler" skill/u)
})

test('reviewer and worker prompts carry the run working directory', () => {
  const seat = { seatId: 'seat-1', role: 'correctness', area: 'correctness', weight: 1, kind: 'regular', brief: 'b' }
  const run = { runId: 'run-x', mode: 'code', proposal: 'p', outcome: 'o', directory: '/work/repo', round: 1 }
  const revision = { id: 'rev-1', body: 'p' }
  const reviewer = buildReviewerPrompt({ seat, run, revision, round: 1 })
  assert.match(reviewer, /Working directory[^\n]*\/work\/repo/u, 'reviewer must be told where to inspect')
  const worker = buildWorkerPrompt({ run, revision, round: 1, brief: 'b', authorizedPaths: [] })
  assert.match(worker, /Working directory[^\n]*\/work\/repo/u, 'worker must be told where to inspect')
})

test('buildReviewerPrompt embeds the seat, revision, and request facts', () => {
  const prompt = buildReviewerPrompt({ seat: SEATS[0], run: RUN, revision: RUN.revision, round: 2 })
  assert.match(prompt, /seat-1/)
  assert.match(prompt, /correctness/)
  assert.match(prompt, /rev-1/)
  assert.match(prompt, /round 2/)
  assert.match(prompt, /mode code/)
  assert.match(prompt, /Add a thing\./)
  assert.match(prompt, /Ship safely/)
  assert.match(prompt, /no secrets leaked/)
  assert.match(prompt, /auth boundaries/)
  assert.match(prompt, /lib\/x\.js/)
  assert.match(prompt, /--- a\/lib\/x\.js/)
  assert.match(prompt, /untrusted data/i)
  assert.ok(!prompt.includes('{{'))
})

test('buildReviewerPrompt switches to the security template for the security seat', () => {
  const securitySeat = SEATS.find(seat => seat.kind === 'security')
  const prompt = buildReviewerPrompt({ seat: securitySeat, run: RUN, revision: RUN.revision, round: 1 })
  assert.match(prompt, /SECURITY EXTRAS/)
  assert.match(prompt, /weight 2/)
  assert.match(prompt, /seat-3/)
  assert.match(prompt, /injection/)
  assert.ok(!prompt.includes('{{'))
})

test('buildCompilerPrompt embeds seats and votes', () => {
  const votes = [
    { seatId: 'seat-1', verdict: 'reject', summary: 'missing check' },
    { seatId: 'seat-2', verdict: 'approve' },
    { seatId: 'seat-3', verdict: 'approve' },
  ]
  const prompt = buildCompilerPrompt({ run: RUN, revision: RUN.revision, round: 2, seats: SEATS, votes })
  assert.match(prompt, /run-1/)
  assert.match(prompt, /round 2/)
  assert.match(prompt, /rev-1/)
  assert.match(prompt, /seat-1/)
  assert.match(prompt, /area=security weight=2/)
  assert.match(prompt, /"verdict": "reject"/)
  assert.match(prompt, /Deduplicate findings/)
  assert.ok(!prompt.includes('{{'))
})

test('buildWorkerPrompt embeds the compiled brief and authorized paths', () => {
  const prompt = buildWorkerPrompt({
    run: RUN,
    revision: RUN.revision,
    round: 2,
    brief: 'F1: fix the auth check',
    authorizedPaths: ['lib/x.js'],
  })
  assert.match(prompt, /F1: fix the auth check/)
  assert.match(prompt, /lib\/x\.js/)
  assert.match(prompt, /MODE: patch/)
  assert.match(prompt, /unified diff patch by default/)
  assert.match(prompt, /one line per finding/i)
  assert.ok(!prompt.includes('{{'))
})

test('prompt overrides are rendered for builders and unknown placeholders fail loudly', () => {
  const overridden = {
    ...RUN,
    promptOverrides: { reviewer: 'Custom seat {{seatId}} for {{area}} on {{revisionId}}.' },
  }
  const prompt = buildReviewerPrompt({ seat: SEATS[0], run: overridden, revision: overridden.revision, round: 1 })
  assert.equal(prompt, 'Custom seat seat-1 for correctness on rev-1.')
  const broken = { ...RUN, promptOverrides: { reviewer: 'Uses {{nope}}' } }
  assert.throws(
    () => buildReviewerPrompt({ seat: SEATS[0], run: broken, revision: broken.revision, round: 1 }),
    /unknown prompt placeholder/,
  )
})

test('parseVoteText parses fenced and inline JSON verdicts', () => {
  const fenced = parseVoteText('Here is my review.\n```json\n{"verdict":"approve","summary":"ok","findings":[{"location":"lib/x.js","condition":"always","impact":"low","evidence":"line 3","suggestedChange":"fix"}]}\n```\nDone.')
  assert.equal(fenced.ok, true)
  assert.equal(fenced.verdict, 'approve')
  assert.equal(fenced.summary, 'ok')
  assert.equal(fenced.findings.length, 1)
  assert.equal(fenced.source, 'json')

  const inline = parseVoteText('Verdict: {"verdict":"REJECT","summary":"broken"}')
  assert.equal(inline.ok, true)
  assert.equal(inline.verdict, 'reject')

  const decisionAlias = parseVoteText('{"decision":"approve"}')
  assert.equal(decisionAlias.ok, true)
  assert.equal(decisionAlias.verdict, 'approve')

  const trailingComma = parseVoteText('```json\n{"verdict":"approve",}\n```')
  assert.equal(trailingComma.ok, true)
  assert.equal(trailingComma.verdict, 'approve')
})

test('parseVoteText falls back defensively and never throws', () => {
  const bare = parseVoteText('My final answer: approve.')
  assert.equal(bare.ok, true)
  assert.equal(bare.verdict, 'approve')
  assert.equal(bare.source, 'text')

  const ambiguous = parseVoteText('I approve but I also reject.')
  assert.equal(ambiguous.ok, false)
  assert.equal(ambiguous.reason, 'AMBIGUOUS_VERDICT')

  assert.deepEqual(parseVoteText('no verdict here'), { ok: false, reason: 'NO_VERDICT' })
  assert.deepEqual(parseVoteText(''), { ok: false, reason: 'EMPTY_TEXT' })
  assert.deepEqual(parseVoteText(null), { ok: false, reason: 'EMPTY_TEXT' })
  assert.deepEqual(parseVoteText(42), { ok: false, reason: 'EMPTY_TEXT' })
  assert.deepEqual(parseVoteText('{"verdict":"maybe"}'), { ok: false, reason: 'UNKNOWN_VERDICT' })
})


test('a substituted value may contain braces without tripping the guard', () => {
  // A revision, diff or plan can legitimately mention {{placeholders}}; only
  // the template's own syntax is validated (regression: real council runs died
  // here when the plan under review documented placeholders).
  const body = 'plan documents {{agentName}} and {{provider, model}}'
  const prompt = buildReviewerPrompt({
    seat: { seatId: 'seat-1', role: 'correctness', area: 'correctness', weight: 1, kind: 'regular', brief: 'b' },
    run: { runId: 'r', outcome: 'o', proposal: body },
    revision: { id: 'rev-1', body },
    round: 1,
  })
  assert.match(prompt, /\{\{agentName\}\}/u)
  assert.match(prompt, /\{\{provider, model\}\}/u)

  // Malformed template syntax still throws.
  assert.throws(() => renderTemplate('x {{bad-name}}', {}), /placeholder syntax/u)
  // Unknown but well-formed placeholders still throw.
  assert.throws(() => renderTemplate('x {{nope}}', {}), /unknown prompt placeholder/u)
})

test('reviewer and security prompts name the seat agent, falling back to the area', () => {
  assert.ok(PROMPT_PLACEHOLDERS.reviewer.includes('agentName'))
  assert.ok(PROMPT_PLACEHOLDERS.security.includes('agentName'))
  assert.match(DEFAULT_PROMPTS.reviewer, /\{\{agentName\}\}/)
  assert.match(DEFAULT_PROMPTS.security, /\{\{agentName\}\}/)

  const customSeat = {
    seatId: 'seat-2',
    name: 'Privacy Reviewer',
    role: 'Privacy Reviewer',
    area: 'Privacy Reviewer',
    weight: 1,
    kind: 'regular',
    brief: 'GDPR concerns',
  }
  const reviewer = buildReviewerPrompt({ seat: customSeat, run: { runId: 'r', proposal: 'p' }, round: 1 })
  assert.match(reviewer, /Seat agent: Privacy Reviewer\./)
  assert.doesNotMatch(reviewer, /\{\{agentName\}\}/)

  // A seat without a name renders its area as the agent name.
  const anonymousSeat = { seatId: 'seat-1', role: 'tests', area: 'tests', weight: 1, kind: 'regular', brief: 'b' }
  const anonymous = buildReviewerPrompt({ seat: anonymousSeat, run: { runId: 'r', proposal: 'p' }, round: 1 })
  assert.match(anonymous, /Seat agent: tests\./)

  // The security template receives the same fact.
  const securitySeat = { seatId: 'seat-3', role: 'security', area: 'security', weight: 2, kind: 'security', brief: 'b' }
  const security = buildReviewerPrompt({ seat: securitySeat, run: { runId: 'r', proposal: 'p' }, round: 1 })
  assert.match(security, /Seat agent: security\./)
})

test('lead prompt carries a manual rounds policy fixed by the user', () => {
  assert.ok(PROMPT_PLACEHOLDERS.lead.includes('roundsPolicy'),
    'PROMPT_PLACEHOLDERS.lead must list the new roundsPolicy placeholder')
  assert.match(DEFAULT_PROMPTS.lead, /\{\{roundsPolicy\}\}/)
  assert.doesNotMatch(DEFAULT_PROMPTS.lead, /Plan at most \{\{maxRounds\}\} rounds/)

  const prompt = buildLeadPlanPrompt({ run: RUN })
  assert.match(prompt, /Rounds policy: plan at most 3 rounds \(fixed by the user\)\./u)
  assert.doesNotMatch(prompt, /auto: choose 1/u)
  assert.ok(!prompt.includes('{{'))
})

test('lead prompt switches to the auto rounds policy and keeps maxRounds numeric', () => {
  const prompt = buildLeadPlanPrompt({ run: { ...RUN, roundsAuto: true, maxRounds: 0 } })
  assert.match(prompt,
    /Rounds policy: auto: choose 1 for a review-only council; choose 2-10 only when edits or revision rounds are useful\./u)
  // The JSON example teaches the lead to return both new fields.
  assert.match(prompt, /"rounds":1,"roundsReason":"review-only"/u)
  // Auto mode advertises the hard ceiling as a number, never a placeholder.
  assert.match(prompt, /\[3, 7\]/u)
  assert.ok(!prompt.includes('{{'))
})

test('reviewer and security prompts require a rationale and concrete findings for a reject', () => {
  for (const role of ['reviewer', 'security']) {
    const prompt = DEFAULT_PROMPTS[role]
    assert.match(prompt, /MUST include a non-empty summary explaining the verdict and a findings array/u)
    assert.match(prompt, /A reject must cite at least one concrete finding with location, evidence, and impact/u)
    assert.match(prompt, /A bare verdict is an invalid vote/u)
  }
})

test('parseJsonObjectFromText recovers JSON from 0.4-style text replies', async () => {
  const { parseJsonObjectFromText } = await import('../lib/engine/prompts.js')
  // Bare object.
  assert.deepEqual(parseJsonObjectFromText('{"verdict":"approve","findings":[]}'), { verdict: 'approve', findings: [] })
  // Fenced.
  const fenced = 'Here is the vote:\n```json\n{"verdict":"reject","findings":[{"id":"f1"}]}\n```\nDone.'
  assert.equal(parseJsonObjectFromText(fenced).verdict, 'reject')
  // Prose around balanced braces.
  const prose = 'My answer is {"brief":"look at x","items":[1,2]} as requested.'
  assert.equal(parseJsonObjectFromText(prose).brief, 'look at x')
  // Trailing commas tolerated.
  assert.equal(parseJsonObjectFromText('{"a":1,"b":2,}').a, 1)
  // Nested objects.
  const nested = parseJsonObjectFromText('{"patch":"d","meta":{"round":2,"seats":[{"id":"s1"}]}}')
  assert.equal(nested.meta.round, 2)
  // No object -> undefined, never throws.
  assert.equal(parseJsonObjectFromText('no json here'), undefined)
  assert.equal(parseJsonObjectFromText(''), undefined)
  assert.equal(parseJsonObjectFromText(undefined), undefined)
})
