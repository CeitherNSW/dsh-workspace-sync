/**
 * Minimal client for the optional sync hub (see docs/HUB-API.md).
 *
 * The hub is a second transport, used when a machine cannot reach a git remote.
 * This module has no npm dependencies: it uses the Node global fetch.
 */

import { createHash } from 'node:crypto'

const DEFAULT_TIMEOUT_MS = 60000

function trimSlash(value) {
  return String(value ?? '').replace(/\/+$/, '')
}

function hashOf(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

export class HubError extends Error {
  constructor(message, { status, code } = {}) {
    super(message)
    this.name = 'HubError'
    this.status = status
    this.code = code
  }
}

export class HubClient {
  /**
   * @param {{ baseUrl: string, repo: string, token?: string, fetchImpl?: typeof fetch, timeoutMs?: number }} options
   */
  constructor(options = {}) {
    this.baseUrl = trimSlash(options.baseUrl)
    this.repo = options.repo || 'default'
    this.token = options.token
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    if (!this.baseUrl) throw new HubError('hub/base-url-missing')
    if (typeof this.fetchImpl !== 'function') throw new HubError('hub/fetch-unavailable')
  }

  url(pathname) {
    return `${this.baseUrl}/hub/v1/repos/${encodeURIComponent(this.repo)}${pathname}`
  }

  async request(pathname, { method = 'GET', body, headers = {}, raw = false, signal } = {}) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)
    if (signal) {
      if (signal.aborted) controller.abort()
      else signal.addEventListener('abort', () => controller.abort(), { once: true })
    }
    try {
      const response = await this.fetchImpl(this.url(pathname), {
        method,
        headers: {
          accept: raw ? 'application/octet-stream' : 'application/json',
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          ...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
          ...headers,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      })
      if (raw) {
        if (!response.ok) throw await this.failure(response)
        const array = new Uint8Array(await response.arrayBuffer())
        return Buffer.from(array)
      }
      if (!response.ok) throw await this.failure(response)
      return await response.json()
    } finally {
      clearTimeout(timer)
    }
  }

  async failure(response) {
    let detail
    try {
      detail = await response.json()
    } catch {
      detail = undefined
    }
    const code = detail?.error ?? `hub/http-${response.status}`
    const message = detail?.message ?? `Sync hub responded ${response.status}`
    return new HubError(message, { status: response.status, code })
  }

  async health(signal) {
    const response = await this.fetchImpl(`${this.baseUrl}/hub/v1/health`, {
      headers: this.token ? { authorization: `Bearer ${this.token}` } : {},
      signal,
    })
    if (!response.ok) throw await this.failure(response)
    return await response.json()
  }

  /** Ask which of `hashes` the server is missing, so only those are uploaded. */
  async plan(deviceId, files, signal) {
    return await this.request('/plan', {
      method: 'POST',
      body: { deviceId, files },
      signal,
    })
  }

  /** Upload one blob, verifying the server stored the bytes we sent. */
  async putObject(hash, buffer, signal) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)
    if (signal) {
      if (signal.aborted) controller.abort()
      else signal.addEventListener('abort', () => controller.abort(), { once: true })
    }
    try {
      const response = await this.fetchImpl(this.url(`/objects/${hash}`), {
        method: 'PUT',
        headers: {
          'content-type': 'application/octet-stream',
          ...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
        },
        body: buffer,
        signal: controller.signal,
      })
      if (!response.ok) throw await this.failure(response)
      return await response.json()
    } finally {
      clearTimeout(timer)
    }
  }

  async commit(payload, signal) {
    return await this.request('/commit', { method: 'POST', body: payload, signal })
  }

  async manifest(since, signal) {
    const query = since === undefined || since === null ? '' : `?since=${encodeURIComponent(String(since))}`
    return await this.request(`/manifest${query}`, { signal })
  }

  async getObject(hash, signal) {
    return await this.request(`/objects/${hash}`, { raw: true, signal })
  }

  async log(limit = 20, signal) {
    return await this.request(`/log?limit=${encodeURIComponent(String(limit))}`, { signal })
  }
}

/**
 * Push a local state to the hub: plan -> upload missing blobs -> commit.
 *
 * @returns {Promise<{ pushed: boolean, revision: number|null, uploaded: number, missing: number, error?: string }>}
 */
/**
 * The hub's manifest contract types `mtimeMs` as an integer, while
 * `fs.stat()` reports a float. Normalize before sending so a real harness
 * home (which is all float mtimes) is accepted instead of rejected with 400.
 */
function manifestEntry(path, entry) {
  return {
    path,
    hash: entry.hash,
    size: Math.round(Number(entry.size) || 0),
    mtimeMs: Math.round(Number(entry.mtimeMs) || 0),
  }
}

export async function hubPush({ client, state, deviceId, baseRevision, message, readBlob, deleted = [], signal }) {
  const files = Object.entries(state.files).map(([path, entry]) => manifestEntry(path, entry))
  const planned = await client.plan(deviceId, files, signal)
  const needed = new Set(planned.missing ?? [])
  let uploaded = 0
  for (const file of files) {
    if (!needed.has(file.hash)) continue
    const buffer = await readBlob(file.path)
    if (hashOf(buffer) !== file.hash) throw new HubError(`hub/blob-changed:${file.path}`)
    await client.putObject(file.hash, buffer, signal)
    uploaded += 1
  }
  const result = await client.commit(
    {
      deviceId,
      baseRevision: baseRevision ?? 0,
      message,
      files,
      // Only paths this device previously mirrored are removed; the hub applies
      // `deleted` on top of its table, so a shared repo keeps other devices' files.
      deleted: Array.isArray(deleted) ? deleted : [],
    },
    signal,
  )
  return {
    pushed: true,
    revision: typeof result.revision === 'number' ? result.revision : null,
    uploaded,
    missing: needed.size,
  }
}

export { hashOf }
