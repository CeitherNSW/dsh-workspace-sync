/**
 * End-to-end mirror test: a real DSH-shaped home, a real git remote, no mocks.
 */

import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, mkdir, rm, writeFile, readFile, stat } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { promisify } from 'node:util'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const run = promisify(execFile)
const here = path.dirname(fileURLToPath(import.meta.url))
const libDir = path.resolve(here, '..', '..', 'packages', 'lib')

async function hasGit() {
  try {
    await run('git', ['--version'])
    return true
  } catch {
    return false
  }
}

const gitAvailable = await hasGit()

let root
let dshHome
let worktreeDir
let remoteDir

before(async () => {
  if (!gitAvailable) return
  root = await mkdtemp(path.join(os.tmpdir(), 'dsh-sync-test-'))
  dshHome = path.join(root, 'home')
  worktreeDir = path.join(root, 'tree')
  remoteDir = path.join(root, 'remote.git')

  // A DSH-shaped home: sessions, storages, credentials and junk that must be ignored.
  await mkdir(path.join(dshHome, 'sessions', '--Users-x-proj--', 'session-abc'), { recursive: true })
  await mkdir(path.join(dshHome, 'storages'), { recursive: true })
  await mkdir(path.join(dshHome, 'attachments', 'ab'), { recursive: true })
  await mkdir(path.join(dshHome, 'cache'), { recursive: true })
  await writeFile(path.join(dshHome, 'sessions', '--Users-x-proj--', 'session-abc', 'session.v4.jsonl.zstd'), 'binary-ish payload')
  await writeFile(path.join(dshHome, 'sessions', '--Users-x-proj--', 'session-abc', 'session.lock'), '')
  await writeFile(path.join(dshHome, 'storages', 'workspace.json'), JSON.stringify({ workspaces: [] }))
  await writeFile(path.join(dshHome, '.credentials.yaml'), 'refs:\n  SECRET: super-secret-token-value\n')
  await writeFile(path.join(dshHome, 'attachments', 'ab', 'blob.bin'), Buffer.alloc(4096, 7))
  await writeFile(path.join(dshHome, 'cache', 'tmp.bin'), 'cache me not')

  await run('git', ['init', '--bare', '--initial-branch=main', remoteDir])
})

after(async () => {
  if (root) await rm(root, { recursive: true, force: true })
})

test('mirrors the home, ignores secrets and locks, and pushes', { skip: !gitAvailable }, async () => {
  const { SyncService } = await import(path.join(libDir, 'sync-service.mjs'))

  const service = new SyncService({
    config: {
      enabled: true,
      transport: 'git',
      remote: remoteDir,
      branch: 'main',
      authorName: 'Sync Test',
      authorEmail: 'sync@test.local',
      maxFileBytes: 1024 * 1024,
    },
    dshHome,
    worktreeDir,
    log: () => {},
    env: { HOME: root, DSH_SYNC_DEVICE_ID: 'test-device' },
  })

  const first = await service.sync({ reason: 'test' })
  assert.equal(first.error, null, `no error: ${first.error}`)
  assert.equal(first.ok, true)
  assert.equal(first.pushed, true, `pushed: ${JSON.stringify(first.detail)}`)
  // Two real files survive: the session log and the storage file. Everything
  // else in the fixture is deliberately ignored.
  assert.equal(first.files, 2, `mirrored exactly the two non-ignored files (got ${first.files})`)

  // The mirror is a real checkout with a real remote.
  const data = path.join(worktreeDir, 'data')
  assert.ok(existsSync(path.join(data, 'storages', 'workspace.json')), 'workspace.json mirrored')
  assert.ok(existsSync(path.join(data, 'sessions', '--Users-x-proj--', 'session-abc', 'session.v4.jsonl.zstd')))

  // Ignored content must never reach the mirror or the repository.
  assert.ok(!existsSync(path.join(data, '.credentials.yaml')), 'credentials excluded')
  assert.ok(!existsSync(path.join(data, 'sessions', '--Users-x-proj--', 'session-abc', 'session.lock')), 'lock excluded')
  assert.ok(!existsSync(path.join(data, 'attachments')), 'attachments excluded')
  assert.ok(!existsSync(path.join(data, 'cache')), 'cache excluded')

  const { stdout: tracked } = await run('git', ['-C', worktreeDir, 'ls-files'])
  assert.ok(!tracked.includes('.credentials.yaml'), 'credentials never committed')
  assert.ok(!tracked.includes('session.lock'), 'locks never committed')
  assert.ok(!tracked.includes('super-secret-token-value'), 'no secret content committed')

  const { stdout: remoteFiles } = await run('git', ['--git-dir', remoteDir, 'ls-tree', '-r', '--name-only', 'main'])
  assert.ok(remoteFiles.includes('storages/workspace.json'), 'landed in the remote')

  const { stdout: log } = await run('git', ['-C', worktreeDir, 'log', '--format=%s'])
  assert.match(log, /^sync test-device /m, 'commit message names the device')

  // A second run with no source change must not create a commit.
  const second = await service.sync({ reason: 'test' })
  assert.equal(second.ok, true)
  assert.equal(second.committed, false, 'idempotent: nothing to commit')

  // Editing a file copies it, deleting a file removes it from the mirror.
  await writeFile(path.join(dshHome, 'storages', 'workspace.json'), JSON.stringify({ workspaces: ['w1'] }))
  await rm(path.join(dshHome, 'sessions', '--Users-x-proj--', 'session-abc', 'session.v4.jsonl.zstd'))
  await rm(path.join(dshHome, 'sessions', '--Users-x-proj--', 'session-abc'), { recursive: true, force: true })

  const third = await service.sync({ reason: 'test' })
  assert.equal(third.ok, true, `third sync ok: ${third.error}`)
  assert.equal(third.committed, true, 'committed a real change')
  assert.ok(third.changed >= 1, 'reported a change')
  assert.ok(third.removed >= 1, 'reported a removal')
  const updated = JSON.parse(await readFile(path.join(data, 'storages', 'workspace.json'), 'utf8'))
  assert.deepEqual(updated, { workspaces: ['w1'] })
  assert.ok(!existsSync(path.join(data, 'sessions')), 'empty directory removed from the mirror')

  // The token never appears anywhere in the run detail.
  const serialized = JSON.stringify(third)
  assert.ok(!serialized.includes('super-secret-token-value'))
})

test('reports unconfigured instead of failing when no remote is set', { skip: !gitAvailable }, async () => {
  const { SyncService } = await import(path.join(libDir, 'sync-service.mjs'))
  const bare = await mkdtemp(path.join(os.tmpdir(), 'dsh-sync-unconfig-'))
  try {
    const service = new SyncService({
      config: { enabled: true, transport: 'git', remote: '', branch: 'main' },
      dshHome,
      worktreeDir: path.join(bare, 'tree'),
      log: () => {},
      env: { HOME: bare },
    })
    assert.equal(service.configured, false)
    const result = await service.sync({ reason: 'test' })
    assert.equal(result.skipped, 'unconfigured')
    assert.equal(result.error, null)
    const snapshot = service.snapshot()
    assert.equal(snapshot.configured, false)
  } finally {
    await rm(bare, { recursive: true, force: true })
  }
})

test('refuses a working tree inside the DSH home', { skip: !gitAvailable }, async () => {
  const { validatePaths } = await import(path.join(libDir, 'sync-service.mjs'))
  const problems = validatePaths({ dshHome, worktreeDir: path.join(dshHome, 'tree') })
  assert.equal(problems.length, 1)
  assert.match(problems[0], /outside/)
  assert.deepEqual(validatePaths({ dshHome, worktreeDir }), [])
})
