/**
 * The three same-origin HTTP routes the Client half uses.
 *
 * They exist because a build-less third-party bundle cannot ship the generated
 * Typert Remote contract the browser Client requires, so the UI reaches the
 * Host service through plain `fetch` calls instead.
 *
 * Every route is owner-authenticated by the web server (`auth: 'required'`),
 * and every mutating route additionally demands a guard header that a
 * cross-site form POST cannot set.
 */

const config = {
  status: '/dsh-workspace-sync/status',
  sync: '/dsh-workspace-sync/sync',
  config: '/dsh-workspace-sync/config',
}

export const GUARD_HEADER = 'x-dsh-workspace-sync'

const MAX_BODY_BYTES = 16384

/** Keys the Settings form may write, with the type each must have. */
export const EDITABLE_CONFIG = Object.freeze({
  remote: 'string',
  branch: 'string',
  enabled: 'boolean',
  autoSync: 'boolean',
  intervalMinutes: 'number',
  maxFileBytes: 'number',
  transport: 'string',
})

/** Secrets the form may write, mapped to the credential reference to use. */
export const EDITABLE_SECRETS = Object.freeze({
  gitToken: (row) => row.gitCredentialRef || 'dsh-workspace-sync/git-token',
  hubToken: (row) => row.hub?.tokenRef || 'dsh-workspace-sync/hub-token',
})

export function writeJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

/** Read a bounded JSON object body; `undefined` means absent or malformed. */
async function readBody(req) {
  if (typeof req?.[Symbol.asyncIterator] !== 'function') return undefined
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) return undefined
    chunks.push(chunk)
  }
  if (chunks.length === 0) return {}
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

function guarded(req) {
  return req.headers?.[GUARD_HEADER] !== undefined
}

/**
 * Build the route table.
 *
 * @param {object} service the workspaceSync service
 * @param {(message: string, level?: string) => void} log
 */
export function createRoutes(service, log) {
  return [
    {
      kind: 'exact',
      path: config.status,
      auth: 'required',
      handler(req, res) {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          writeJson(res, 405, { error: 'method-not-allowed', message: 'Use GET.' })
          return
        }
        // The snapshot contains no secret: only the credential reference name.
        writeJson(res, 200, { ok: true, snapshot: service.snapshot() })
      },
    },
    {
      kind: 'exact',
      path: config.sync,
      auth: 'required',
      async handler(req, res) {
        if (req.method !== 'POST') {
          writeJson(res, 405, { error: 'method-not-allowed', message: 'Use POST.' })
          return
        }
        if (!guarded(req)) {
          writeJson(res, 403, { error: 'missing-guard-header', message: `Send ${GUARD_HEADER}.` })
          return
        }
        try {
          const result = await service.sync({ reason: 'ui' })
          writeJson(res, 200, { ok: Boolean(result.ok), result, snapshot: service.snapshot() })
        } catch (error) {
          log(`ui sync failed: ${error?.message ?? error}`, 'error')
          writeJson(res, 500, { ok: false, error: error?.message ?? String(error) })
        }
      },
    },
    {
      kind: 'exact',
      path: config.config,
      auth: 'required',
      async handler(req, res) {
        if (req.method !== 'POST') {
          writeJson(res, 405, { error: 'method-not-allowed', message: 'Use POST.' })
          return
        }
        if (!guarded(req)) {
          writeJson(res, 403, { error: 'missing-guard-header', message: `Send ${GUARD_HEADER}.` })
          return
        }
        const body = await readBody(req)
        if (body === undefined) {
          writeJson(res, 400, { error: 'invalid-body', message: 'Expected a JSON object.' })
          return
        }

        const saved = []
        const rejected = []
        try {
          // Ordinary fields go through the config editor, so the user's patch
          // layer keeps its comments and other plugins' rows.
          for (const [field, kind] of Object.entries(EDITABLE_CONFIG)) {
            if (!Object.prototype.hasOwnProperty.call(body, field)) continue
            const value = body[field]
            const wrongType =
              (kind === 'number' && !Number.isFinite(Number(value))) ||
              (kind === 'string' && typeof value !== 'string') ||
              (kind === 'boolean' && typeof value !== 'boolean')
            if (wrongType) {
              rejected.push(`${field} must be a ${kind}`)
              continue
            }
            const accepted = await service.saveConfig(field, kind === 'number' ? Number(value) : value)
            if (accepted) saved.push(field)
            else rejected.push(`${field} cannot be saved in this profile`)
          }
          // A secret goes to the credential store, never into a config file.
          for (const [field, refFor] of Object.entries(EDITABLE_SECRETS)) {
            if (!Object.prototype.hasOwnProperty.call(body, field)) continue
            const value = body[field]
            if (typeof value !== 'string') {
              rejected.push(`${field} must be a string`)
              continue
            }
            const accepted = await service.saveSecret(refFor(service.config), value)
            if (accepted) saved.push(field)
            else rejected.push(`${field} cannot be stored in this profile`)
          }
        } catch (error) {
          log(`config write failed: ${error?.message ?? error}`, 'error')
          writeJson(res, 500, { ok: false, error: error?.message ?? String(error) })
          return
        }

        writeJson(res, 200, {
          ok: rejected.length === 0,
          saved,
          rejected,
          snapshot: service.snapshot(),
        })
      },
    },
  ]
}
