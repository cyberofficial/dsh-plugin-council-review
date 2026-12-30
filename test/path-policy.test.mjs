/**
 * Unit tests for the apply-mode authorized-path policy and git worktree observer.
 * Pure path/glob/patch logic plus a fake git exec; no filesystem or git process needed.
 */
import assert from 'node:assert/strict'
import { resolve as pathResolve } from 'node:path'
import test from 'node:test'

import {
  evaluateChangeSet, formatAuthorizationError, globToRegExp, parsePatchPaths,
  patternMatches, prepareAuthorizedPatterns, resolveCandidate, validateAuthorizedPatterns,
} from '../lib/host/path-policy.js'
import { createGitInspector, parseNameListZ } from '../lib/host/git-changes.js'

const ROOT = pathResolve('council-test-root')

test('resolveCandidate accepts in-root relative/absolute paths and rejects escapes', () => {
  assert.deepEqual(resolveCandidate(ROOT, 'src/a.js'), { abs: pathResolve(ROOT, 'src/a.js'), rel: 'src/a.js' })
  assert.deepEqual(resolveCandidate(ROOT, 'src\\deep\\a.js'), { abs: pathResolve(ROOT, 'src/deep/a.js'), rel: 'src/deep/a.js' })
  assert.equal(resolveCandidate(ROOT, '../outside.js'), null)
  assert.equal(resolveCandidate(ROOT, 'src/../../outside.js'), null)
  assert.equal(resolveCandidate(ROOT, pathResolve(ROOT, '..', 'other', 'x.js')), null)
  assert.equal(resolveCandidate(ROOT, '../' + 'x.js'), null)
  assert.equal(resolveCandidate(ROOT, '..foo').rel, '..foo')
  assert.equal(resolveCandidate(ROOT, ''), null)
})

test('prepareAuthorizedPatterns normalizes paths and rejects escapes', () => {
  const prepared = prepareAuthorizedPatterns(ROOT, ['src/**', 'docs', './test/unit.js', pathResolve(ROOT, 'lib', 'x.js')])
  assert.deepEqual(prepared.patterns, ['src/**', 'docs', 'test/unit.js', 'lib/x.js'])
  assert.deepEqual(prepared.errors, [])
  const bad = prepareAuthorizedPatterns(ROOT, ['../secret', 'src/../x.js', pathResolve(ROOT, '..', 'outside.js')])
  assert.equal(bad.patterns.length, 0)
  assert.equal(bad.errors.length, 3)
  assert.match(bad.errors[0], /must not contain/)
  assert.match(bad.errors[2], /outside the review directory/)
  assert.equal(validateAuthorizedPatterns(ROOT, ['src/**']).length, 0)
  assert.equal(validateAuthorizedPatterns(ROOT, ['../x']).length, 1)
})

test('patternMatches handles exact paths, directory prefixes and globs', () => {
  assert.equal(patternMatches('src/a.js', 'src'), true)
  assert.equal(patternMatches('src/deep/a.js', 'src'), true)
  assert.equal(patternMatches('src2/a.js', 'src'), false)
  assert.equal(patternMatches('src/a.js', 'src/a.js'), true)
  assert.equal(patternMatches('src/b.js', 'src/a.js'), false)
  assert.equal(patternMatches('src/a.js', 'src/*'), true)
  assert.equal(patternMatches('src/deep/a.js', 'src/*'), false)
  assert.equal(patternMatches('src/deep/a.js', 'src/**'), true)
  assert.equal(patternMatches('a.ts', '**/*.ts'), true)
  assert.equal(patternMatches('src/deep/a.ts', '**/*.ts'), true)
  assert.equal(patternMatches('a.json', '*.json'), true)
  assert.equal(patternMatches('src/a.json', '*.json'), false)
  assert.equal(patternMatches('src/a.js', 'src/?.js'), true)
  assert.equal(patternMatches('src/ab.js', 'src/?.js'), false)
  assert.equal(patternMatches('a+b.js', 'a+b.js'), true)
  assert.equal(globToRegExp('a+b.js').test('aab.js'), false)
})

test('parsePatchPaths reads old and new headers and skips /dev/null', () => {
  const patch = [
    'diff --git a/src/a.js b/src/a.js',
    '--- a/src/a.js',
    '+++ b/src/a.js',
    '@@ -1 +1 @@',
    '-old',
    '+new',
    'diff --git a/old.js b/new.js',
    '--- a/old.js',
    '+++ b/new.js',
    '--- /dev/null',
    '+++ b/created.js',
  ].join('\n')
  const paths = parsePatchPaths(patch)
  assert.deepEqual(paths, ['src/a.js', 'old.js', 'new.js', 'created.js'])
  const stamped = parsePatchPaths('--- a/src/a.js\t2026-12-30 00:00:00\n+++ b/src/a.js\t2026-12-30 00:00:00')
  assert.deepEqual(stamped, ['src/a.js'])
  assert.deepEqual(parsePatchPaths(''), [])
})

test('evaluateChangeSet accepts authorized filesChanged, patch and observed paths', () => {
  const evaluation = evaluateChangeSet({
    root: ROOT,
    authorizedPaths: ['src/**', 'docs/readme.md'],
    filesChanged: ['src/a.js', 'docs/readme.md'],
    patch: '--- a/src/a.js\n+++ b/src/a.js\n+change',
    observedFiles: ['src/new.js'],
  })
  assert.equal(evaluation.ok, true)
  assert.deepEqual(evaluation.violations, [])
  assert.deepEqual(evaluation.patternErrors, [])
  assert.ok(evaluation.allowed.includes('src/a.js'))
  assert.ok(evaluation.allowed.includes('docs/readme.md'))
  assert.ok(evaluation.allowed.includes('src/new.js'))
})

test('evaluateChangeSet blocks unauthorized filesChanged, patch and worktree paths', () => {
  const declared = evaluateChangeSet({ root: ROOT, authorizedPaths: ['src/**'], filesChanged: ['src/a.js', 'docs/secret.md'] })
  assert.equal(declared.ok, false)
  assert.deepEqual(declared.violations, [{ path: 'docs/secret.md', reason: 'not-authorized', source: 'filesChanged' }])
  const patched = evaluateChangeSet({ root: ROOT, authorizedPaths: ['src/**'], patch: '--- a/src/a.js\n+++ b/evil.js\n+1' })
  assert.equal(patched.ok, false)
  assert.deepEqual(patched.violations.map(v => v.path), ['evil.js'])
  assert.equal(patched.violations[0].source, 'patch')
  const observed = evaluateChangeSet({ root: ROOT, authorizedPaths: ['src/**'], observedFiles: ['other/file.txt'] })
  assert.equal(observed.ok, false)
  assert.deepEqual(observed.violations, [{ path: 'other/file.txt', reason: 'not-authorized', source: 'worktree' }])
})

test('evaluateChangeSet blocks root escapes, empty authorizedPaths and bad patterns', () => {
  const escaped = evaluateChangeSet({
    root: ROOT,
    authorizedPaths: ['src/**'],
    filesChanged: ['../evil.js', pathResolve(ROOT, '..', 'foreign.js')],
  })
  assert.equal(escaped.ok, false)
  assert.equal(escaped.violations.length, 2)
  assert.ok(escaped.violations.every(v => v.reason === 'outside-root'))
  const noAllowlist = evaluateChangeSet({ root: ROOT, authorizedPaths: [], filesChanged: ['src/a.js'] })
  assert.equal(noAllowlist.ok, false)
  assert.equal(noAllowlist.violations[0].reason, 'not-authorized')
  const badPattern = evaluateChangeSet({ root: ROOT, authorizedPaths: ['../secret'] })
  assert.equal(badPattern.ok, false)
  assert.equal(badPattern.patternErrors.length, 1)
  const unchanged = evaluateChangeSet({ root: ROOT, authorizedPaths: ['src/**'] })
  assert.equal(unchanged.ok, true)
})

test('formatAuthorizationError names the violating paths and recovery hint', () => {
  const evaluation = evaluateChangeSet({ root: ROOT, authorizedPaths: ['src/**'], filesChanged: ['docs/secret.md'] })
  const message = formatAuthorizationError(evaluation)
  assert.match(message, /authorized_paths/)
  assert.match(message, /docs\/secret\.md/)
  assert.match(message, /not-authorized/)
  assert.match(message, /git checkout/)
  const patternMessage = formatAuthorizationError(evaluateChangeSet({ root: ROOT, authorizedPaths: ['../secret'] }))
  assert.match(patternMessage, /Invalid authorized_paths/)
})

test('parseNameListZ parses NUL-separated git output', () => {
  assert.deepEqual(parseNameListZ('a.js\0dir/b.js\0'), ['a.js', 'dir/b.js'])
  assert.deepEqual(parseNameListZ(''), [])
  assert.deepEqual(parseNameListZ(undefined), [])
})

test('git inspector snapshots and computes new worktree paths', async () => {
  const calls = []
  let phase = 'before'
  const fakeExec = async (file, args, options) => {
    calls.push({ file, args, cwd: options.cwd })
    assert.equal(file, 'git')
    if (args.includes('--others')) return { stdout: phase === 'before' ? '' : 'new-untracked.js\0' }
    return { stdout: phase === 'before' ? 'src/existing.js\0' : 'src/existing.js\0src/new.js\0' }
  }
  const inspector = createGitInspector({ execFile: fakeExec })
  const before = await inspector.snapshot('/review-root')
  assert.equal(before.available, true)
  assert.deepEqual([...before.paths], ['src/existing.js'])
  phase = 'after'
  assert.deepEqual(await inspector.delta('/review-root', before), ['src/new.js', 'new-untracked.js'])
  assert.ok(calls.every(call => call.cwd === '/review-root'))
})

test('git inspector degrades to unavailable when git fails', async () => {
  const failing = createGitInspector({ execFile: async () => { throw new Error('spawn EPERM') } })
  const snapshot = await failing.snapshot('/review-root')
  assert.equal(snapshot.available, false)
  assert.equal(snapshot.paths.size, 0)
  assert.deepEqual(await failing.delta('/review-root', snapshot), [])
})
