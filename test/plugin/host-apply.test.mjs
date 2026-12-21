/**
 * Exercises the Host half through a stub Cordis context: no Harness needed.
 *
 * This is the closest offline check that `apply()` wires what it claims, and
 * that the two HTTP routes answer correctly.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { promisify } from 'node:util'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const run = promisify(execFile)
const here = path.dirname(fileURLToPath(import.meta.url))
const packageDir = path.resolve(here, '..', '..', 'packages')

async function hasGit() {
  try {
    await run('git', ['--version'])
    return true
  } catch {
    return false
  }
}

const gitAvailable = await hasGit()

/** A minimal Cordis context that records everything the plugin registers. */
function createStubContext() {
  const record = {
    provided: new Map(),
    tools: [],
    routes: [],
    listeners: [],
    effects: [],
    warnings: [],
    logs: [],
  }
  const logger = {
    info: (message) => record.logs.push(['info', message]),
    warn: (message) => record.warnings.push(message),
    error: (message) => record.logs.push(['error', message]),
  }
  const ctx = {
    logger,
    // Cordis resolves an optional service by name; services provided by another
    // plugin appear as context properties, which `get` reflects here.
    get(name) {
      return ctx[name]
    },
    provide(name, value) {
      record.provided.set(name, value)
      return () => record.provided.delete(name)
    },
    on(name, listener) {
      record.listeners.push({ name, listener })
      return () => {}
    },
    effect(execute) {
      // Real Cordis runs the body immediately and collects its disposer.
      const dispose = execute()
      record.effects.push({ execute, dispose: typeof dispose === 'function' ? dispose : () => {} })
      return () => {
        if (typeof dispose === 'function') dispose()
      }
    },
    tools: {
      register(tool) {
        record.tools.push(tool)
        return () => {}
      },
    },
    webServer: {
      register(route) {
        record.routes.push(route)
        return () => {
          const at = record.routes.indexOf(route)
          if (at >= 0) record.routes.splice(at, 1)
        }
      },
    },
    /**
     * Cordis' deferred dependency: run the callback now if the named services
     * are already available, and again whenever they change. The stub runs it
     * only when every requested service exists — enough to model a webServer
     * that is (or is not yet) present at apply time.
     */
    inject(deps, callback) {
      const names = Array.isArray(deps) ? deps : Object.keys(deps)
      const ready = names.every((name) => ctx[name] !== undefined)
      if (ready) {
        record.injected = record.injected ?? []
        record.injected.push(names)
        callback(ctx)
      } else {
        record.deferred = record.deferred ?? []
        record.deferred.push({ names, callback })
      }
      return () => {}
    },
  }
  return { ctx, record }
}

function createResponse() {
  const res = {
    status: null,
    headers: null,
    body: '',
    writeHead(status, headers) {
      res.status = status
      res.headers = headers
    },
    end(body = '') {
      res.body = String(body)
    },
  }
  return res
}

async function withFixture(fn) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-sync-apply-'))
  try {
    const dshHome = path.join(root, 'home')
    await mkdir(path.join(dshHome, 'storages'), { recursive: true })
    await writeFile(path.join(dshHome, 'storages', 'workspace.json'), '{"workspaces":[]}')
    await writeFile(path.join(dshHome, '.credentials.yaml'), 'refs: {}\n')
    await mkdir(path.join(dshHome, 'attachments'), { recursive: true })
    await writeFile(path.join(dshHome, 'attachments', 'big.bin'), Buffer.alloc(2048, 3))

    let remote = ''
    if (gitAvailable) {
      remote = path.join(root, 'remote.git')
      await run('git', ['init', '--bare', '--initial-branch=main', remote])
    }

    await fn({
      root,
      dshHome,
      remote,
      worktreeDir: path.join(root, 'tree'),
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

test('apply() provides the service, the tool, and the two routes', async () => {
  await withFixture(async ({ root, dshHome, worktreeDir }) => {
    const { apply } = await import(path.join(packageDir, 'index.js'))
    const { ctx, record } = createStubContext()

    apply(ctx, {
      dshHome,
      worktreeDir,
      transport: 'git',
      remote: '',
      branch: 'main',
      enabled: true,
      httpRoute: true,
    })

    // The service is the single implementation behind the tool and the routes.
    const service = record.provided.get('workspaceSync')
    assert.ok(service, 'provides the workspaceSync service')
    assert.equal(typeof service.sync, 'function')
    assert.equal(typeof service.snapshot, 'function')

    // The agent tool is registered with the model-facing name.
    assert.equal(record.tools.length, 1)
    assert.equal(record.tools[0].name, 'workspace_sync')
    assert.ok(Array.isArray(record.tools[0].parameters.properties.action.enum))

    // Exactly the three documented routes, all owner-authenticated.
    assert.deepEqual(
      record.routes.map((route) => `${route.kind} ${route.path}`).sort(),
      [
        'exact /dsh-workspace-sync/config',
        'exact /dsh-workspace-sync/status',
        'exact /dsh-workspace-sync/sync',
      ],
    )
    for (const route of record.routes) assert.equal(route.auth, 'required')

    const statusRoute = record.routes.find((route) => route.path.endsWith('/status'))
    const syncRoute = record.routes.find((route) => route.path.endsWith('/sync'))

    // GET /status answers JSON.
    const ok = createResponse()
    await statusRoute.handler({ method: 'GET', headers: {} }, ok)
    assert.equal(ok.status, 200)
    assert.match(ok.headers['content-type'], /application\/json/)
    assert.equal(ok.headers['cache-control'], 'no-store')
    const payload = JSON.parse(ok.body)
    assert.equal(payload.ok, true)
    assert.equal(payload.snapshot.configured, false)
    assert.equal(payload.snapshot.transport, 'git')

    // A non-GET method is refused rather than silently handled.
    const bad = createResponse()
    await statusRoute.handler({ method: 'POST', headers: {} }, bad)
    assert.equal(bad.status, 405)

    // The mutating route refuses a request without the guard header.
    const unsafe = createResponse()
    await syncRoute.handler({ method: 'POST', headers: {} }, unsafe)
    assert.equal(unsafe.status, 403)
    assert.equal(JSON.parse(unsafe.body).error, 'missing-guard-header')

    // It also refuses a cross-origin-style request that only sends Origin.
    const forged = createResponse()
    await syncRoute.handler({ method: 'POST', headers: { origin: 'https://evil.example' } }, forged)
    assert.equal(forged.status, 403)

    // A GET on the mutating route is refused.
    const wrongMethod = createResponse()
    await syncRoute.handler({ method: 'GET', headers: {} }, wrongMethod)
    assert.equal(wrongMethod.status, 405)

    // Every effect body ran and returned a disposer, so unload is clean and the
    // routes are withdrawn from the web server.
    assert.ok(record.effects.length > 0, 'registered effects')
    for (const effect of record.effects) {
      assert.doesNotThrow(() => effect.dispose())
    }
    assert.equal(record.routes.length, 0, 'unloading withdraws the routes')
  })
})

test('routes are registered when webServer becomes available after apply', async () => {
  await withFixture(async ({ dshHome, worktreeDir }) => {
    const { apply } = await import(path.join(packageDir, 'index.js'))
    const { ctx, record } = createStubContext()

    // webServer is absent at apply time — the load order that previously left
    // the routes unregistered forever (the Client half then saw 404).
    delete ctx.webServer

    apply(ctx, { dshHome, worktreeDir, transport: 'git', remote: '', branch: 'main', enabled: true })

    assert.equal(record.routes.length, 0, 'no routes yet: the service is not active')
    assert.ok(record.deferred?.length > 0, 'the plugin waits for webServer instead of giving up')

    // The web server comes up later: the deferred callback registers the routes.
    ctx.webServer = {
      register(route) {
        record.routes.push(route)
        return () => {
          const at = record.routes.indexOf(route)
          if (at >= 0) record.routes.splice(at, 1)
        }
      },
    }
    for (const deferred of record.deferred) deferred.callback(ctx)
    assert.equal(record.routes.length, 3, 'routes registered once the service appears')
  })
})

test('the config route edits fields and stores the token as a credential', async () => {
  await withFixture(async ({ dshHome, worktreeDir }) => {
    const { apply } = await import(path.join(packageDir, 'index.js'))
    const { ctx, record } = createStubContext()

    // A config editor and a credential service, both recording what they store.
    const edits = []
    const secrets = { set: [], unset: [] }
    ctx.configEditor = {
      async edit(entry, change) {
        edits.push(change({ remote: '', branch: 'main' }, {}))
      },
    }
    ctx.fiber = { entry: { id: 'workspace-sync' } }
    ctx.credentials = {
      async resolve() {
        return undefined
      },
      async set(ref, value) {
        secrets.set.push([ref, value])
      },
      async unset(ref) {
        secrets.unset.push(ref)
      },
    }

    apply(ctx, {
      dshHome,
      worktreeDir,
      transport: 'git',
      remote: '',
      branch: 'main',
      enabled: true,
      gitCredentialRef: 'dsh-workspace-sync/git-token',
    })

    const configRoute = record.routes.find((route) => route.path.endsWith('/config'))

    // The guard header is required here too.
    const unguarded = createResponse()
    await configRoute.handler({ method: 'POST', headers: {}, async *[Symbol.asyncIterator]() {} }, unguarded)
    assert.equal(unguarded.status, 403)

    const post = (body) => ({
      method: 'POST',
      headers: { 'x-dsh-workspace-sync': '1' },
      async *[Symbol.asyncIterator]() {
        yield Buffer.from(JSON.stringify(body))
      },
    })

    // Ordinary fields go to the config editor; the token to the credential store.
    const ok = createResponse()
    await configRoute.handler(
      post({ remote: 'https://github.com/me/repo.git', branch: 'trunk', autoSync: true, gitToken: 'ghp_example' }),
      ok,
    )
    assert.equal(ok.status, 200, ok.body)
    const payload = JSON.parse(ok.body)
    assert.equal(payload.ok, true, JSON.stringify(payload.rejected))
    assert.deepEqual(payload.saved.sort(), ['autoSync', 'branch', 'gitToken', 'remote'].sort())
    assert.equal(edits.length, 3, 'three ordinary fields went through the editor')
    assert.equal(edits[0].remote, 'https://github.com/me/repo.git')
    assert.deepEqual(secrets.set, [['dsh-workspace-sync/git-token', 'ghp_example']])

    // The status snapshot never echoes the stored secret back to the page.
    assert.ok(!ok.body.includes('ghp_example'), 'the token is not reflected in the response')

    // An empty token clears the stored reference instead of storing a blank.
    const cleared = createResponse()
    await configRoute.handler(post({ gitToken: '' }), cleared)
    assert.equal(cleared.status, 200)
    assert.deepEqual(secrets.unset, ['dsh-workspace-sync/git-token'])

    // Mistyped fields are reported rather than written.
    const bad = createResponse()
    await configRoute.handler(post({ intervalMinutes: 'soon', autoSync: 'yes' }), bad)
    const badPayload = JSON.parse(bad.body)
    assert.equal(badPayload.ok, false)
    assert.equal(badPayload.rejected.length, 2)
    const before = edits.length
    await configRoute.handler(post({ autoSync: 'yes' }), createResponse())
    assert.equal(edits.length, before, 'a rejected field is never written')

    // Malformed JSON is refused.
    const malformed = createResponse()
    await configRoute.handler(
      {
        method: 'POST',
        headers: { 'x-dsh-workspace-sync': '1' },
        async *[Symbol.asyncIterator]() {
          yield Buffer.from('{not json')
        },
      },
      malformed,
    )
    assert.equal(malformed.status, 400)
  })
})

test('the config route reports rejection when no editor exists', async () => {
  await withFixture(async ({ dshHome, worktreeDir }) => {
    const { apply } = await import(path.join(packageDir, 'index.js'))
    const { ctx, record } = createStubContext()
    // No configEditor and no credentials in this profile.
    apply(ctx, { dshHome, worktreeDir, transport: 'git', remote: '', branch: 'main', enabled: true })
    const configRoute = record.routes.find((route) => route.path.endsWith('/config'))
    const res = createResponse()
    await configRoute.handler(
      {
        method: 'POST',
        headers: { 'x-dsh-workspace-sync': '1' },
        async *[Symbol.asyncIterator]() {
          yield Buffer.from(JSON.stringify({ remote: 'https://example.invalid/x.git', gitToken: 't' }))
        },
      },
      res,
    )
    assert.equal(res.status, 200)
    const payload = JSON.parse(res.body)
    assert.equal(payload.ok, false, 'nothing was silently dropped')
    assert.equal(payload.rejected.length, 2)
    assert.deepEqual(payload.saved, [])
  })
})

test('a guarded sync performs the mirror and reports it', { skip: !gitAvailable }, async () => {
  await withFixture(async ({ root, dshHome, remote, worktreeDir }) => {
    const { apply } = await import(path.join(packageDir, 'index.js'))
    const { ctx, record } = createStubContext()
    apply(ctx, {
      dshHome,
      worktreeDir,
      transport: 'git',
      remote,
      branch: 'main',
      enabled: true,
      authorName: 'Apply Test',
      authorEmail: 'apply@test.local',
    })
    const syncRoute = record.routes.find((route) => route.path.endsWith('/sync'))

    const res = createResponse()
    await syncRoute.handler(
      { method: 'POST', headers: { 'x-dsh-workspace-sync': '1' } },
      res,
    )
    assert.equal(res.status, 200, `body: ${res.body}`)
    const payload = JSON.parse(res.body)
    assert.equal(payload.ok, true, `result: ${JSON.stringify(payload.result)}`)
    assert.equal(payload.result.pushed, true)
    assert.ok(payload.result.files >= 1)
    assert.equal(payload.snapshot.state, 'ready')
    assert.ok(payload.snapshot.lastSyncAt)

    // The mirror excludes the sensitive file and includes the real data.
    const { stdout: tracked } = await run('git', ['-C', worktreeDir, 'ls-files'])
    assert.ok(tracked.includes('data/storages/workspace.json'))
    assert.ok(!tracked.includes('.credentials.yaml'))
  })
})

test('agent tool actions run through the same service', { skip: !gitAvailable }, async () => {
  await withFixture(async ({ dshHome, remote, worktreeDir }) => {
    const { apply } = await import(path.join(packageDir, 'index.js'))
    const { ctx, record } = createStubContext()
    apply(ctx, { dshHome, worktreeDir, transport: 'git', remote, branch: 'main', enabled: true })
    const tool = record.tools[0]

    const status = await tool.execute({ action: 'status' }, {})
    assert.equal(status.action, 'status')
    assert.equal(status.configured, true)

    const plan = await tool.execute({ action: 'plan' }, {})
    assert.ok(plan.added >= 1, 'plan sees the pending files')

    const check = await tool.execute({ action: 'check' }, {})
    assert.equal(check.ok, true, `check: ${check.error}`)

    const pushed = await tool.execute({ action: 'sync', push: true }, {})
    assert.equal(pushed.ok, true, `sync: ${pushed.error}`)
    assert.equal(pushed.pushed, true)

    // status now reflects the completed run
    const after = await tool.execute({ action: 'status' }, {})
    assert.equal(after.state, 'ready')
    assert.ok(after.files >= 1)
  })
})

test('the plugin loads without a remote and warns instead of throwing', async () => {
  await withFixture(async ({ dshHome, worktreeDir }) => {
    const { apply } = await import(path.join(packageDir, 'index.js'))
    const { ctx, record } = createStubContext()
    assert.doesNotThrow(() =>
      apply(ctx, { dshHome, worktreeDir, transport: 'git', remote: '', branch: 'main' }),
    )
    assert.ok(record.logs.some(([, message]) => message.includes('ready')))
  })
})

test('a missing home directory warns and still loads', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-sync-missing-'))
  try {
    const { apply } = await import(path.join(packageDir, 'index.js'))
    const { ctx, record } = createStubContext()
    assert.doesNotThrow(() =>
      apply(ctx, {
        dshHome: path.join(root, 'does-not-exist'),
        worktreeDir: path.join(root, 'tree'),
        transport: 'git',
        remote: '',
      }),
    )
    assert.ok(record.warnings.some((message) => message.includes('does not exist')))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
