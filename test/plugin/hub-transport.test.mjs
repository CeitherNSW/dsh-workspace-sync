/**
 * End-to-end tests for the plugin's `hub` transport against the real hub
 * server: two consecutive syncs (revision persistence), deletion propagation
 * (device-owned), and a second device sharing the same hub repository.
 *
 * Skips gracefully when the server file is missing.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, mkdir, writeFile, rm, readFile, access } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, '..', '..')
const hubPath = path.join(repoRoot, 'server', 'hub.mjs')
const libDir = path.join(repoRoot, 'packages', 'lib')

const serverExists = await access(hubPath).then(() => true, () => false)
const skip = serverExists ? false : 'server/hub.mjs is not available'

async function startHub(root) {
  const tokenFile = path.join(root, 'hub-token')
  const token = 'test-token-hub-transport'
  await writeFile(tokenFile, token + '\n')
  const dataDir = path.join(root, 'hub-data')
  const child = spawn(process.execPath, [hubPath, '--port', '0', '--data', dataDir, '--token-file', tokenFile], {
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stderr = ''
  child.stderr.on('data', (c) => { stderr += c.toString() })
  const base = await new Promise((resolve, reject) => {
    let out = ''
    const timer = setTimeout(() => reject(new Error('hub start timeout: ' + stderr)), 10000)
    child.stdout.on('data', (c) => {
      out += c.toString()
      const m = /http:\/\/127\.0\.0\.1:\d+/.exec(out)
      if (m) { clearTimeout(timer); resolve(m[0]) }
    })
    child.once('exit', (code) => { clearTimeout(timer); reject(new Error(`hub exited ${code}: ${stderr}`)) })
  })
  return { child, base, token, dataDir }
}

async function stopHub(handle) {
  if (handle?.child) {
    handle.child.kill('SIGTERM')
    await new Promise((resolve) => {
      handle.child.once('exit', resolve)
      setTimeout(resolve, 2000)
    })
  }
}

function makeService(root, name, hub, device) {
  return import(path.join(libDir, 'sync-service.mjs')).then(({ SyncService }) => new SyncService({
    config: { enabled: true, transport: 'hub', hub: { baseUrl: hub.base, repo: 'shared' } },
    dshHome: path.join(root, name, 'home'),
    worktreeDir: path.join(root, name, 'tree'),
    log: () => {},
    env: { HOME: root, DSH_SYNC_DEVICE_ID: device },
  }))
}

test('hub transport: consecutive syncs, deletions and a second device', { skip }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-hub-transport-'))
  const hub = await startHub(root)
  const previousToken = process.env.DSH_SYNC_HUB_TOKEN
  process.env.DSH_SYNC_HUB_TOKEN = hub.token
  try {
    const { SyncService } = await import(path.join(libDir, 'sync-service.mjs'))

    // Device A: a harness-shaped home.
    const homeA = path.join(root, 'a', 'home')
    await mkdir(path.join(homeA, 'storages'), { recursive: true })
    await mkdir(path.join(homeA, 'sessions'), { recursive: true })
    await writeFile(path.join(homeA, 'storages', 'workspace.json'), '{"v":1}')
    await writeFile(path.join(homeA, 'sessions', 's1.jsonl'), 'session one')
    await writeFile(path.join(homeA, '.credentials.yaml'), 'refs:\n  KEY: secret-value\n')

    const a = await makeService(root, 'a', hub, 'device-a')

    const first = await a.sync({ reason: 't1' })
    assert.equal(first.ok, true, `first sync ok: ${first.error}`)
    assert.equal(first.pushed, true)
    assert.equal(first.files, 2, 'credentials excluded, two files mirrored')
    assert.equal(first.conflict, false)

    // Revision must be remembered, otherwise the second push is 409.
    const second = await a.sync({ reason: 't2' })
    assert.equal(second.ok, true, `second sync ok: ${second.error}`)
    assert.equal(second.pushed, true, 'second consecutive hub sync succeeds')
    assert.equal(second.conflict, false)

    // Change one file and remove another: the hub manifest must reflect both.
    await writeFile(path.join(homeA, 'storages', 'workspace.json'), '{"v":2}')
    await rm(path.join(homeA, 'sessions', 's1.jsonl'))
    const third = await a.sync({ reason: 't3' })
    assert.equal(third.ok, true, `third sync ok: ${third.error}`)
    assert.equal(third.removed, 1)
    assert.equal(third.pushed, true)

    const { HubClient } = await import(path.join(libDir, 'hub-client.mjs'))
    const client = new HubClient({ baseUrl: hub.base, repo: 'shared', token: hub.token })
    const manifest = await client.manifest(undefined)
    const paths = manifest.files.map((f) => f.path).sort()
    assert.deepEqual(paths, ['storages/workspace.json'], `hub manifest paths: ${JSON.stringify(paths)}`)
    const blob = await client.getObject(manifest.files[0].hash)
    assert.equal(blob.toString(), '{"v":2}', 'the updated content is on the hub')

    // Device B: different home sharing the same hub repo. It must not delete A's
    // file, and A's file must survive B's commit.
    const homeB = path.join(root, 'b', 'home')
    await mkdir(path.join(homeB, 'storages'), { recursive: true })
    await writeFile(path.join(homeB, 'storages', 'other.json'), '{"b":true}')
    const b = await makeService(root, 'b', hub, 'device-b')
    const bFirst = await b.sync({ reason: 'b1' })
    assert.equal(bFirst.ok, true, `device B sync ok: ${bFirst.error}`)
    assert.equal(bFirst.pushed, true)

    const afterB = await client.manifest(undefined)
    const afterPaths = afterB.files.map((f) => f.path).sort()
    assert.deepEqual(
      afterPaths,
      ['storages/other.json', 'storages/workspace.json'],
      `both devices' files coexist: ${JSON.stringify(afterPaths)}`,
    )
    assert.equal(afterB.revision, manifest.revision + 1)
  } finally {
    if (previousToken === undefined) delete process.env.DSH_SYNC_HUB_TOKEN
    else process.env.DSH_SYNC_HUB_TOKEN = previousToken
    await stopHub(hub)
    await rm(root, { recursive: true, force: true })
  }
})

test('hub transport: a stale revision is retried against the fresh manifest', { skip }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-hub-stale-'))
  const hub = await startHub(root)
  const previousToken = process.env.DSH_SYNC_HUB_TOKEN
  process.env.DSH_SYNC_HUB_TOKEN = hub.token
  try {
    const { SyncService } = await import(path.join(libDir, 'sync-service.mjs'))
    const homeA = path.join(root, 'a', 'home')
    await mkdir(path.join(homeA, 'storages'), { recursive: true })
    await writeFile(path.join(homeA, 'storages', 'workspace.json'), '{"v":1}')
    const svc = await makeService(root, 'a', hub, 'device-a')
    const first = await svc.sync({ reason: 'one' })
    assert.equal(first.ok, true, `first: ${first.error}`)

    await writeFile(path.join(homeA, 'storages', 'workspace.json'), '{"v":2}')
    // Simulate a stale remembered revision (e.g. state restored from an old copy).
    const stateFile = path.join(root, 'a', 'tree', '.dsh-sync', 'hub-state.json')
    await writeFile(stateFile, JSON.stringify({ revision: 0, repo: 'shared', baseUrl: hub.base, deviceId: 'device-a' }))

    const second = await svc.sync({ reason: 'two' })
    assert.equal(second.ok, true, `stale revision retried: ${second.error}`)
    assert.equal(second.pushed, true)
    assert.equal(second.conflict, true, 'the conflict is reported')

    const { HubClient } = await import(path.join(libDir, 'hub-client.mjs'))
    const client = new HubClient({ baseUrl: hub.base, repo: 'shared', token: hub.token })
    const manifest = await client.manifest(undefined)
    assert.ok(manifest.revision >= 2, 'a new revision was committed after the retry')
  } finally {
    if (previousToken === undefined) delete process.env.DSH_SYNC_HUB_TOKEN
    else process.env.DSH_SYNC_HUB_TOKEN = previousToken
    await stopHub(hub)
    await rm(root, { recursive: true, force: true })
  }
})
