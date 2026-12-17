/**
 * The model-facing `workspace_sync` tool.
 *
 * Kept separate from the Cordis wiring so the schema and the execute body can
 * be validated against the real harness schema compiler in a plain Node process.
 */

import { sanitizeRemote } from './sync-service.mjs'

function text(value) {
  return [{ type: 'text', text: value }]
}

function humanBytes(bytes) {
  const value = Number(bytes) || 0
  if (value < 1024) return `${value} B`
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KiB`
  if (value < 1024 * 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(1)} MiB`
  return `${(value / (1024 * 1024 * 1024)).toFixed(2)} GiB`
}

const ACTIONS = new Set(['status', 'check', 'plan', 'sync'])

/**
 * A raw JSON-Schema tool owns its argument validation, so this runs before any
 * branch. Throwing a plain Error is the documented failure path for a raw tool.
 */
function assertArgs(args) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    throw new Error('workspace_sync expects an object argument')
  }
  const { action, push, message } = args
  if (typeof action !== 'string') throw new Error('workspace_sync requires a string "action"')
  if (!ACTIONS.has(action)) throw new Error(`unknown action "${action}"; expected one of ${[...ACTIONS].join(', ')}`)
  if (push !== undefined && typeof push !== 'boolean') throw new Error('"push" must be a boolean when present')
  if (message !== undefined && typeof message !== 'string') throw new Error('"message" must be a string when present')
  for (const key of Object.keys(args)) {
    if (key !== 'action' && key !== 'push' && key !== 'message') {
      throw new Error(`unknown argument "${key}"`)
    }
  }
}

/** Raw JSON-Schema tool definition; no dependency on a schema library. */
export function createTool(service) {
  return {
    name: 'workspace_sync',
    description:
      'Synchronize this machine\'s DeepSeek Harness home directory (sessions, settings, plugins) with the configured git remote or sync hub. ' +
      'Use action "status" to inspect the mirror, "check" to test connectivity, "plan" to list pending changes, and "sync" to mirror and push.',
    // `parameters` is raw JSON Schema: a raw definition owns its own argument
    // validation, which `assertArgs` below performs before any branch runs.
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['status', 'check', 'plan', 'sync'],
          description: 'Which operation to perform.',
        },
        push: {
          type: 'boolean',
          description: 'For action "sync": set false to commit locally without pushing. Defaults to true.',
        },
        message: {
          type: 'string',
          description: 'Optional human-readable note recorded in the sync history.',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          action: { type: 'string' },
          ok: { type: 'boolean' },
          state: { type: 'string' },
          configured: { type: 'boolean' },
          transport: { type: 'string' },
          remote: { type: 'string' },
          branch: { type: 'string' },
          deviceId: { type: 'string' },
          files: { type: 'number' },
          bytes: { type: 'number' },
          added: { type: 'number' },
          changed: { type: 'number' },
          removed: { type: 'number' },
          committed: { type: 'boolean' },
          pushed: { type: 'boolean' },
          conflict: { type: 'boolean' },
          lastSyncAt: { oneOf: [{ type: 'string' }, { type: 'null' }] },
          error: { oneOf: [{ type: 'string' }, { type: 'null' }] },
        },
        required: ['action', 'ok', 'state'],
        additionalProperties: false,
      },
      render(args, value) {
        const head = `workspace_sync ${args.action}: ${value.ok ? 'ok' : 'failed'}`
        const detail = value.error
          ? `\n${value.error}`
          : `\n${value.files ?? 0} files, ${humanBytes(value.bytes ?? 0)}${value.pushed ? ', pushed' : value.committed ? ', committed locally' : ''}`
        return text(head + detail)
      },
    },
    isConcurrencySafe() {
      return false
    },
    async execute(args, exec) {
      assertArgs(args)
      const action = String(args.action)
      exec?.signal?.throwIfAborted?.()
      if (action === 'status' || action === 'plan') {
        const snapshot = service.snapshot()
        if (action === 'plan') {
          const { plan } = await service.scan({ mirror: false })
          return {
            action,
            ok: true,
            state: service.state,
            configured: snapshot.configured,
            transport: snapshot.transport,
            remote: snapshot.remote,
            branch: snapshot.branch,
            deviceId: snapshot.deviceId,
            files: snapshot.files,
            bytes: snapshot.bytes,
            added: plan.added.length,
            changed: plan.changed.length,
            removed: plan.removed.length,
            committed: false,
            pushed: false,
            conflict: false,
            lastSyncAt: snapshot.lastSyncAt ?? null,
            error: null,
          }
        }
        return {
          action,
          ok: snapshot.lastError === null,
          state: snapshot.state,
          configured: snapshot.configured,
          transport: snapshot.transport,
          remote: snapshot.remote,
          branch: snapshot.branch,
          deviceId: snapshot.deviceId,
          files: snapshot.files,
          bytes: snapshot.bytes,
          added: 0,
          changed: 0,
          removed: 0,
          committed: false,
          pushed: false,
          conflict: false,
          lastSyncAt: snapshot.lastSyncAt ?? null,
          error: snapshot.lastError ?? null,
        }
      }

      if (action === 'check') {
        const probe = await service.check()
        return {
          action,
          ok: Boolean(probe.ok),
          state: service.state,
          configured: service.configured,
          transport: service.transport,
          remote: sanitizeRemote(service.remote),
          branch: service.branch,
          deviceId: service.deviceId,
          files: service.files,
          bytes: service.bytes,
          added: 0,
          changed: 0,
          removed: 0,
          committed: false,
          pushed: false,
          conflict: false,
          lastSyncAt: service.snapshot().lastSyncAt ?? null,
          error: probe.ok ? null : probe.detail ?? 'connectivity check failed',
        }
      }

      const result = await service.sync({ reason: 'tool', push: args.push !== false, message: args.message })
      exec?.signal?.throwIfAborted?.()
      const value = {
        action,
        ok: Boolean(result.ok),
        state: service.state,
        configured: service.configured,
        transport: service.transport,
        remote: sanitizeRemote(service.remote),
        branch: service.branch,
        deviceId: service.deviceId,
        files: result.files,
        bytes: result.bytes,
        added: result.added,
        changed: result.changed,
        removed: result.removed,
        committed: Boolean(result.committed),
        pushed: Boolean(result.pushed),
        conflict: Boolean(result.conflict),
        lastSyncAt: result.finishedAt ?? null,
        error: result.error ?? (result.skipped ? `skipped: ${result.skipped}` : null),
      }
      return value
    },
  }
}
