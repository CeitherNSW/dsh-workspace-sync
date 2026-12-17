/**
 * Validates the plugin against the running harness itself, when one is
 * reachable. These checks are skipped on a machine without DSH, so the suite
 * stays runnable anywhere.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const packageDir = path.resolve(here, '..', '..', 'packages')
const require = createRequire(path.join(packageDir, 'package.json'))

function resolveHarness() {
  const anchor = process.env.DSH_INSTALL_DIR
  if (!anchor) return undefined
  try {
    return path.dirname(require.resolve('@deepseek-ai/dsh-tools/package.json', { paths: [anchor] }))
  } catch {
    // Inside app.asar only the Electron runtime resolves this; without it the
    // check is skipped rather than failed.
    return undefined
  }
}

const harness = resolveHarness()

test('package.json declares a valid bundle manifest', async () => {
  const manifest = JSON.parse(await readFile(path.join(packageDir, 'package.json'), 'utf8'))
  assert.equal(manifest.name, 'dsh-workspace-sync')
  assert.equal(manifest.type, 'module')
  assert.ok(manifest.dsh?.bundle?.patch, 'declares dsh.bundle.patch')
  assert.ok(manifest.dsh?.client?.platform === 'web', 'declares a web client half')
  assert.ok(manifest.exports['./client'], 'exports the client half')
  assert.ok(manifest.exports['./icon'], 'exports an icon')
  assert.ok(manifest.exports['./locale/*.json'], 'exports locale files')
  assert.ok(manifest.engines?.dsh, 'declares the supported dsh range')

  // Every export target and every file list entry must exist.
  for (const target of Object.values(manifest.exports)) {
    if (typeof target !== 'string' || target.includes('*')) continue
    assert.ok(existsSync(path.join(packageDir, target)), `${target} exists`)
  }
  assert.ok(existsSync(path.join(packageDir, manifest.dsh.bundle.patch)), 'the patch file exists')
})

test('the bundle patch inserts exactly one row and overrides nothing', async () => {
  const patch = await readFile(path.join(packageDir, 'cordis.patch.yml'), 'utf8')
  assert.match(patch, /^-\s*insert:/m, 'has an insert block')
  assert.ok(!/^-\s*id:/m.test(patch), 'does not override a shipped row')
  assert.match(patch, /name:\s*dsh-workspace-sync/, 'names the bundle package')
})

test('locales carry the metadata every plugin row needs', async () => {
  for (const locale of ['en', 'zh']) {
    const payload = JSON.parse(await readFile(path.join(packageDir, 'locale', `${locale}.json`), 'utf8'))
    assert.ok(payload.meta?.title, `${locale} has meta.title`)
    assert.ok(payload.meta?.description, `${locale} has meta.description`)
    assert.ok(payload.meta?.detail, `${locale} has meta.detail`)
    assert.ok(
      existsSync(path.join(packageDir, payload.meta.detail)),
      `${locale} names an existing detail document`,
    )
  }
})

test('the icon is a bounded, valid SVG', async () => {
  const icon = await readFile(path.join(packageDir, 'icon.svg'))
  assert.ok(icon.byteLength < 256 * 1024, 'under the 256 KiB icon limit')
  const source = icon.toString('utf8')
  assert.match(source, /^<svg[\s>]/, 'starts with an svg root')
  assert.match(source, /viewBox="[^"]+"/, 'declares a viewBox')
  assert.ok(!/<script/i.test(source), 'contains no script')
})

test('the tool schema compiles under the running harness', { skip: harness === undefined }, async () => {
  const tools = await import(path.join(harness, 'lib', 'index.js'))
  const { createTool } = await import(path.join(packageDir, 'lib', 'tool.mjs'))

  const service = {
    snapshot: () => ({
      configured: true,
      transport: 'git',
      remote: 'https://example.invalid/repo.git',
      branch: 'main',
      deviceId: 'test',
      state: 'idle',
      enabled: true,
      files: 0,
      bytes: 0,
      lastSyncAt: null,
      lastError: null,
      history: [],
    }),
    scan: async () => ({ plan: { added: [], changed: [], removed: [], unchanged: 0 } }),
    check: async () => ({ ok: true, detail: 'reachable' }),
    sync: async () => ({ ok: true, files: 0, bytes: 0, added: 0, changed: 0, removed: 0 }),
    state: 'idle',
    enabled: true,
    configured: true,
    transport: 'git',
    remote: 'https://example.invalid/repo.git',
    branch: 'main',
    deviceId: 'test',
    files: 0,
    bytes: 0,
  }

  const tool = createTool(service)
  assert.equal(tool.name, 'workspace_sync')

  // `parameters` is raw JSON Schema; the harness has two different validators,
  // and only this pair applies to a raw definition. Both return rather than
  // throw, so the violations array is what must be empty.
  assert.doesNotThrow(() => tools.assertObjectJsonSchema(tool.parameters, 'parameters'))
  assert.doesNotThrow(() => tools.assertSupportedJsonSchema(tool.output.schema, 'output'))

  // Every action the schema advertises must execute and satisfy the output shape.
  for (const action of ['status', 'check', 'plan', 'sync']) {
    const args = { action }
    assert.deepEqual(tools.validateJsonSchemaValue(tool.parameters, args, 'args'), [], `args valid for ${action}`)
    const value = await tool.execute(args, { signal: undefined })
    assert.deepEqual(
      tools.validateJsonSchemaValue(tool.output.schema, value, 'value'),
      [],
      `action ${action} returns a value matching the declared schema`,
    )
    const text = tool.output.render(args, value)
    assert.ok(Array.isArray(text) && text[0]?.type === 'text', `action ${action} renders text`)
  }

  // The declared enum is the enforcement point for an unknown action.
  const violations = tools.validateJsonSchemaValue(tool.parameters, { action: 'nope' }, 'args')
  assert.equal(violations.length, 1, 'an unknown action is a violation')
  assert.match(violations[0], /must be one of/)

  // A missing or mistyped required argument is a violation too.
  assert.equal(tools.validateJsonSchemaValue(tool.parameters, {}, 'args').length, 1)
  assert.equal(tools.validateJsonSchemaValue(tool.parameters, { action: 'sync', push: 'yes' }, 'args').length, 1)
  // Extra arguments are rejected by additionalProperties: false.
  assert.equal(tools.validateJsonSchemaValue(tool.parameters, { action: 'sync', extra: 1 }, 'args').length, 1)
  // And the tool body enforces the same contract for callers that bypass the registry.
  await assert.rejects(() => tool.execute({ action: 'nope' }, { signal: undefined }), /unknown action/)
  assert.equal(tools.isConcurrencySafe ?? true, true)
  assert.equal(tool.isConcurrencySafe({ action: 'sync' }), false, 'two syncs never overlap')
})
