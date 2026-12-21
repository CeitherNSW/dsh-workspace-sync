/**
 * dsh-workspace-sync — Host half.
 *
 * Mirrors the DeepSeek Harness home directory into a git working tree and
 * pushes it to a credentialed remote. Exposes:
 *   - the `workspaceSync` Cordis service (the single implementation used by
 *     every caller),
 *   - the `workspace_sync` agent tool,
 *   - three same-origin routes the Client half uses for status, sync and
 *     configuration,
 *   - optional automatic pushes after a turn and on a fixed interval.
 *
 * No DSH package is imported as a module: everything is reached through the
 * Cordis context, so the bundle has no build step and no dependencies.
 */

import { existsSync, mkdirSync } from 'node:fs'
import path from 'node:path'

import { SyncService, defaultPaths, validatePaths } from './lib/sync-service.mjs'
import { createTool } from './lib/tool.mjs'
import { createRoutes } from './lib/routes.mjs'

export const name = 'dsh-workspace-sync'

/** `tools` is required for the agent tool; credentials and webServer are optional. */
export const inject = ['tools']

const SERVICE_KEY = 'workspaceSync'

function createLogger(ctx) {
  let logger
  try {
    const service = ctx.logger
    logger = typeof service === 'function' ? service('workspace-sync') : service
  } catch {
    logger = undefined
  }
  return (message, level = 'info') => {
    try {
      const emit = logger?.[level] ?? logger?.info
      emit?.call(logger, String(message))
    } catch {
      /* logging must never break a sync */
    }
  }
}

export function apply(ctx, config = {}) {
  const log = createLogger(ctx)

  const paths = defaultPaths(config)
  const problems = validatePaths(paths)
  if (problems.length > 0) {
    // A missing home is a configuration problem, not a crash: the plugin still
    // loads so the user can fix it in Settings.
    log(problems.join('; '), 'warn')
  }

  const worktreeDir = paths.worktreeDir
  try {
    if (worktreeDir && !existsSync(worktreeDir)) mkdirSync(worktreeDir, { recursive: true })
    if (worktreeDir && !existsSync(path.join(worktreeDir, '.git'))) {
      mkdirSync(path.join(worktreeDir, '.dsh-sync'), { recursive: true })
    }
  } catch (error) {
    log(`could not prepare the working tree: ${error?.message ?? error}`, 'error')
  }

  const service = new SyncService({
    config,
    dshHome: paths.dshHome,
    worktreeDir,
    log,
    env: globalThis.process?.env ?? {},
  })

  // The credential service is resolved lazily so a profile without it still
  // loads and falls back to the ambient environment variable.
  Object.defineProperty(service, 'credentials', {
    get() {
      try {
        return ctx.get('credentials')
      } catch {
        return undefined
      }
    },
    configurable: true,
  })

  service.problems = problems
  ctx.provide(SERVICE_KEY, service)

  ctx.effect(() => {
    const dispose = ctx.tools.register(createTool(service))
    return () => dispose()
  }, 'workspace-sync.tool')

  // The config editor persists ordinary fields; the credential service stores
  // secrets. Both are optional, so a profile without them still loads and the
  // Settings form reports the rejection instead of silently dropping a value.
  Object.defineProperty(service, 'configEditor', {
    get() {
      try {
        return ctx.get('configEditor')
      } catch {
        return undefined
      }
    },
    configurable: true,
  })
  Object.defineProperty(service, 'fiberEntry', {
    get() {
      try {
        return ctx.fiber?.entry
      } catch {
        return undefined
      }
    },
    configurable: true,
  })

  // `webServer` is an optional service that may not be active yet when this
  // plugin loads (the load order is not fixed). Reading it once at apply time
  // would then never register the routes. `ctx.inject` runs the callback when
  // the service becomes available, and tears it down and re-runs if it changes.
  if (config.httpRoute !== false) {
    ctx.inject(['webServer'], (subCtx) => {
      try {
        const webServer = subCtx.webServer ?? subCtx.get('webServer')
        if (!webServer?.register) return
        subCtx.effect(() => {
          const disposers = createRoutes(service, log).map((route) => webServer.register(route))
          return () => {
            for (const dispose of disposers) {
              try {
                dispose()
              } catch (error) {
                log(`route cleanup failed: ${error?.message ?? error}`, 'warn')
              }
            }
          }
        }, 'workspace-sync.http')
        log('registered the status, sync and config routes')
      } catch (error) {
        log(`could not register the status routes: ${error?.message ?? error}`, 'warn')
      }
    })
  } else {
    log('httpRoute is false; the agent tool and auto-sync still work')
  }

  const debounceMs = Math.max(5000, Number(config.debounceMs) || 45000)
  const intervalMinutes = Number(config.intervalMinutes) || 0
  let debounce = null

  const scheduleAuto = (reason) => {
    if (config.autoSync !== true || !service.enabled || !service.configured) return
    if (debounce) clearTimeout(debounce)
    debounce = setTimeout(() => {
      debounce = null
      service.sync({ reason }).catch((error) => log(`auto sync failed: ${error?.message ?? error}`, 'error'))
    }, debounceMs)
    if (typeof debounce.unref === 'function') debounce.unref()
  }

  ctx.effect(() => {
    const dispose = ctx.on(
      'session/event',
      (_session, event) => {
        if (event?.type === 'turn/end') scheduleAuto('turn')
      },
      { global: true },
    )
    return () => {
      if (debounce) clearTimeout(debounce)
      debounce = null
      dispose?.()
    }
  }, 'workspace-sync.auto')

  if (intervalMinutes > 0) {
    ctx.effect(() => {
      const interval = setInterval(() => {
        if (config.autoSync !== true) return
        service.sync({ reason: 'interval' }).catch((error) => log(`interval sync failed: ${error?.message ?? error}`, 'error'))
      }, intervalMinutes * 60000)
      if (typeof interval.unref === 'function') interval.unref()
      return () => clearInterval(interval)
    }, 'workspace-sync.interval')
  }

  log(
    `ready (transport=${service.transport}, configured=${service.configured}, tree=${worktreeDir || 'unset'})`,
  )
}

export { SyncService }
