/**
 * Orchestrates one mirror: scan the DSH home, publish it into a git working
 * tree, and push it through the configured transport.
 *
 * This module deliberately holds no DSH imports so it can be unit-tested with a
 * plain Node runtime. Everything it needs from the harness (the credential
 * service, a logger, the config) is injected through the constructor.
 */

import { existsSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { hostname } from 'node:os'
import path from 'node:path'

import { buildState, applyToWorktree, readManifest, planSync, DEFAULT_IGNORE_PATTERNS } from './sync-core.mjs'
import { ensureRepo, syncRepo, remoteHead } from './git-sync.mjs'
import { HubClient, hubPush } from './hub-client.mjs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'

const HISTORY_LIMIT = 20
const DEFAULT_MAX_FILE_BYTES = 8 * 1024 * 1024

export function slug(value) {
  return String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'device'
}

/** Remove any embedded userinfo from a remote URL before it reaches a log or the UI. */
export function sanitizeRemote(remote) {
  const value = String(remote ?? '')
  if (value === '') return ''
  try {
    const url = new URL(value)
    if (url.username || url.password) {
      url.username = ''
      url.password = ''
      return url.toString()
    }
    return url.toString()
  } catch {
    return value
  }
}

export function resolveDeviceId(env = globalThis.process?.env ?? {}) {
  const explicit = env.DSH_SYNC_DEVICE_ID
  if (explicit) return slug(explicit)
  return slug(hostname())
}

/**
 * @param {object} options
 * @param {object} options.config           row config from cordis.patch.yml
 * @param {string} options.dshHome          absolute DSH home to mirror
 * @param {string} options.worktreeDir      absolute working tree root
 * @param {(message: string, level?: string) => void} [options.log]
 */
/**
 * Regenerable bulk that would otherwise dominate the mirror: downloaded
 * toolchains and installed plugin dependencies. Both are restored by the
 * harness and `pnpm install`, so they are excluded unless `includeHeavy` is on.
 */
export const HEAVY_IGNORE_PATTERNS = Object.freeze(['dsh-runtimes/**', '**/node_modules/**'])

export class SyncService {
  constructor(options) {
    const config = options.config ?? {}
    this.config = config
    this.dshHome = options.dshHome
    this.worktreeDir = options.worktreeDir
    this.dataDir = path.join(this.worktreeDir, 'data')
    this.log = options.log ?? (() => {})
    this.deviceId = resolveDeviceId(options.env)
    this.history = []
    this.lastError = null
    this.lastRun = null
    this.state = 'idle'
    this.message = null
    this.files = 0
    this.bytes = 0
    this.lastScanManifest = undefined
    this.pendingPlan = undefined
    this.running = null
  }

  get enabled() {
    return this.config.enabled !== false
  }

  get transport() {
    return this.config.transport === 'hub' ? 'hub' : 'git'
  }

  get branch() {
    return this.config.branch || 'main'
  }

  get remote() {
    return this.config.remote || ''
  }

  get configured() {
    if (this.transport === 'hub') return Boolean(this.config.hub?.baseUrl)
    return Boolean(this.remote)
  }

  ignorePatterns() {
    const extra = Array.isArray(this.config.ignore) ? this.config.ignore : []
    const heavy = this.config.includeHeavy === true ? [] : HEAVY_IGNORE_PATTERNS
    return [...DEFAULT_IGNORE_PATTERNS, ...heavy, ...extra]
  }

  maxFileBytes() {
    const configured = Number(this.config.maxFileBytes)
    return Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_MAX_FILE_BYTES
  }

  /** Read the token for the active transport, per operation, never cached. */
  async resolveToken() {
    const credentials = this.credentials
    const isHub = this.transport === 'hub'
    const ref = isHub ? this.config.hub?.tokenRef : this.config.gitCredentialRef
    const envName = (isHub ? this.config.hub?.tokenEnv : this.config.tokenEnv) || (isHub ? 'DSH_SYNC_HUB_TOKEN' : 'DSH_SYNC_GIT_TOKEN')
    if (credentials && ref) {
      try {
        const resolved = await credentials.resolve(ref)
        if (resolved?.value) return { value: resolved.value, source: resolved.source ?? 'credential-store' }
      } catch (error) {
        this.log(`credential lookup failed: ${error?.message ?? error}`, 'warn')
      }
    }
    const ambient = globalThis.process?.env?.[envName]
    if (ambient) return { value: ambient, source: `env:${envName}` }
    return undefined
  }

  snapshot() {
    const last = this.history[0]
    return {
      enabled: this.enabled,
      transport: this.transport,
      configured: this.configured,
      state: this.state,
      message: this.message,
      files: this.files,
      bytes: this.bytes,
      deviceId: this.deviceId,
      dshHome: this.dshHome,
      worktree: this.worktreeDir,
      remote: sanitizeRemote(this.remote),
      branch: this.branch,
      autoSync: Boolean(this.config.autoSync),
      intervalMinutes: Number(this.config.intervalMinutes) || 0,
      lastError: this.lastError,
      lastSyncAt: this.lastRun?.finishedAt ?? null,
      lastSync: last ?? null,
      history: this.history.slice(0, HISTORY_LIMIT),
      ignored: this.ignorePatterns().length,
    }
  }

  /** Scan and mirror only; used for the status panel and by sync(). */
  async scan({ mirror = true } = {}) {
    this.state = 'scanning'
    this.message = null
    const previous = this.lastScanManifest ?? (await readManifest(this.worktreeDir))
    const state = await buildState(this.dshHome, {
      ignore: this.ignorePatterns(),
      maxFileBytes: this.maxFileBytes(),
      deviceId: this.deviceId,
    })
    this.files = Object.keys(state.files).length
    this.bytes = state.stats.bytes
    this.pendingPlan = planSync(previous?.files, state.files)
    this.lastScanManifest = state
    if (!mirror) return { state, plan: this.pendingPlan }
    this.state = 'copying'
    const applied = await applyToWorktree(state, this.dshHome, this.dataDir)
    // The mirror manifest embeds a generation timestamp; without a stable value
    // every run would look like a change and produce an empty commit. Only the
    // timestamp is normalized — the file set and every hash stay authoritative.
    await this.stabilizeManifest(state)
    this.lastScanManifest = await readManifest(this.worktreeDir) ?? state
    return { state, plan: this.pendingPlan, applied }
  }

  /**
   * Rewrite the manifest with a timestamp derived from its own content, so an
   * unchanged mirror is byte-identical across runs.
   */
  async stabilizeManifest(state) {
    const manifestPath = path.join(this.worktreeDir, '.dsh-sync', 'manifest.json')
    const files = Object.fromEntries(Object.entries(state.files).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
    const digest = createHash('sha256')
      .update(`${state.deviceId}\n`)
      .update(JSON.stringify(files))
      .digest('hex')
    const generatedAt = `epoch:${digest.slice(0, 16)}`
    const manifest = {
      version: 1,
      deviceId: state.deviceId,
      generatedAt,
      files,
    }
    const serialized = JSON.stringify(manifest, null, 2) + '\n'
    try {
      const current = await readFile(manifestPath, 'utf8')
      if (current === serialized) return
    } catch {
      /* write it below */
    }
    await writeFile(manifestPath, serialized)
  }

  /**
   * Run one full synchronization. Concurrent callers share the in-flight run.
   * @param {{ reason?: string, push?: boolean }} [options]
   */
  async sync(options = {}) {
    if (this.running) return await this.running
    const reason = options.reason ?? 'manual'
    const startedAt = Date.now()
    this.running = (async () => {
      const result = {
        at: new Date(startedAt).toISOString(),
        finishedAt: null,
        reason,
        ok: false,
        skipped: null,
        committed: false,
        pushed: false,
        conflict: false,
        uploaded: 0,
        files: 0,
        bytes: 0,
        added: 0,
        changed: 0,
        removed: 0,
        durationMs: 0,
        detail: [],
        error: null,
      }
      try {
        if (!this.enabled) {
          result.skipped = 'disabled'
          return result
        }
        if (!this.configured) {
          result.skipped = 'unconfigured'
          this.state = 'idle'
          this.message = 'no-remote'
          return result
        }
        const { state, plan, applied } = await this.scan({ mirror: true })
        result.files = Object.keys(state.files).length
        result.bytes = state.stats.bytes
        result.added = plan.added.length
        result.changed = plan.changed.length
        result.removed = plan.removed.length

        this.state = 'syncing'
        if (this.transport === 'hub') {
          result.detail = await this.pushHub(state, reason, plan.removed)
          result.pushed = result.detail.pushed ?? false
          result.uploaded = result.detail.uploaded ?? 0
          result.committed = result.pushed
          result.conflict = result.detail.conflict === true
        } else {
          const token = await this.resolveToken()
          const prepared = await ensureRepo({
            dir: this.worktreeDir,
            remote: this.remote,
            branch: this.branch,
            token: token?.value,
          })
          const synced = await syncRepo({
            dir: this.worktreeDir,
            remote: this.remote,
            branch: this.branch,
            token: token?.value,
            deviceId: this.deviceId,
            message: `sync ${this.deviceId} ${new Date(startedAt).toISOString()} (${reason})`,
            authorName: this.config.authorName,
            authorEmail: this.config.authorEmail,
            push: options.push !== false,
            // A conflicted rebase resets the working tree, which removes the
            // mirrored files; rebuild them from the source before recommitting.
            regenerate: async () => {
              const fresh = await this.scan({ mirror: true })
              if (Object.keys(fresh.state.files).length === 0) {
                throw new Error('refusing to publish an empty mirror')
              }
            },
          })
          result.committed = synced.committed
          result.pushed = synced.pushed
          result.conflict = synced.conflict
          result.detail = synced.log ?? []
          result.checkout = prepared?.created === true ? 'created' : 'existing'
          result.tokenSource = token?.source ?? null
        }
        result.ok = true
        this.lastError = null
        this.state = 'ready'
        this.message = null
      } catch (error) {
        result.error = error?.message ?? String(error)
        this.lastError = result.error
        this.state = 'error'
        this.message = result.error
        this.log(`sync failed: ${result.error}`, 'error')
      } finally {
        result.finishedAt = new Date().toISOString()
        result.durationMs = Date.now() - startedAt
        this.lastRun = result
        this.history.unshift(result)
        if (this.history.length > HISTORY_LIMIT) this.history.length = HISTORY_LIMIT
      }
      return result
    })()
    try {
      return await this.running
    } finally {
      this.running = null
    }
  }

  /**
   * Read this device's remembered hub revision, if any. The hub uses it as the
   * optimistic-concurrency token (`baseRevision`); without persisting it every
   * push after the first would be refused with 409 stale-revision.
   */
  async readHubState() {
    try {
      const raw = await readFile(path.join(this.worktreeDir, '.dsh-sync', 'hub-state.json'), 'utf8')
      const parsed = JSON.parse(raw)
      if (parsed && typeof parsed === 'object' && Number.isInteger(parsed.revision)) return parsed
    } catch {
      /* no state yet */
    }
    return undefined
  }

  async writeHubState(next) {
    const file = path.join(this.worktreeDir, '.dsh-sync', 'hub-state.json')
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, JSON.stringify(next, null, 2) + '\n')
  }

  async pushHub(state, reason, removed = []) {
    const token = await this.resolveToken()
    const hub = {
      baseUrl: this.config.hub?.baseUrl,
      repo: this.config.hub?.repo ?? 'default',
    }
    const client = new HubClient({ ...hub, token: token?.value })
    const remembered = await this.readHubState()
    // A state file for a different hub/repo must not leak its revision here.
    const usable = remembered && remembered.repo === hub.repo && remembered.baseUrl === hub.baseUrl
    let baseRevision = usable ? remembered.revision : (this.config.hub?.revision ?? 0)

    const attempt = async (basis) => {
      const result = await hubPush({
        client,
        state,
        deviceId: this.deviceId,
        baseRevision: basis,
        message: `sync ${this.deviceId} (${reason})`,
        deleted: removed,
        readBlob: async (relPath) => await readFile(path.join(this.dshHome, relPath)),
      })
      if (Number.isInteger(result.revision)) {
        await this.writeHubState({ revision: result.revision, repo: hub.repo, baseUrl: hub.baseUrl, deviceId: this.deviceId })
      }
      return result
    }

    try {
      return { ...(await attempt(baseRevision)), tokenSource: token?.source ?? null }
    } catch (error) {
      // Another device committed first: take the server's revision and re-apply
      // our file table on top of it, as the hub contract prescribes.
      const conflict = error && (error.status === 409 || error.code === 'stale-revision')
      if (!conflict) throw error
      const fresh = await client.manifest(undefined)
      const revision = Number.isInteger(fresh?.revision) ? fresh.revision : undefined
      if (revision === undefined) throw error
      await this.writeHubState({ revision, repo: hub.repo, baseUrl: hub.baseUrl, deviceId: this.deviceId })
      const retried = await attempt(revision)
      return { ...retried, conflict: true, tokenSource: token?.source ?? null }
    }
  }

  static get editableFields() {
    return ['remote', 'branch', 'transport', 'enabled', 'autoSync', 'intervalMinutes', 'maxFileBytes']
  }

  /**
   * Persist one ordinary field through the profile's config editor, so the
   * user's own patch layer keeps its comments and other plugins' rows.
   *
   * The editor and the fiber entry belong to the plugin's context; both are
   * injected as plain functions to keep this module free of harness imports.
   *
   * @param {string} field
   * @param {unknown} value
   * @returns {Promise<boolean>} whether the write was accepted
   */
  async saveConfig(field, value) {
    const editor = this.configEditor
    const entry = this.fiberEntry
    if (!editor?.edit || entry === undefined) return false
    await editor.edit(entry, (current) => ({ ...current, [field]: value }))
    // The row's config restarts the plugin; keep the live copy in step so the
    // next snapshot before the restart is still truthful.
    this.config = { ...this.config, [field]: value }
    return true
  }

  /**
   * Store or clear one credential through the credential service.
   *
   * The token is held as a credential *reference*, the same half `resolve`
   * reads, so `set`/`unset` is the matching write path. `set` rejects an empty
   * value by contract, so clearing uses `unset`.
   *
   * @param {string} ref credential reference key
   * @param {string} value empty clears the reference
   * @returns {Promise<boolean>} whether the write was accepted
   */
  async saveSecret(ref, value) {
    const credentials = this.credentials
    if (!credentials || !ref) return false
    if (value === '') await credentials.unset(ref)
    else await credentials.set(ref, value)
    return true
  }

  /** Cheap connectivity probe used by the UI before a first sync. */  async check() {
    if (this.transport === 'hub') {
      try {
        const token = await this.resolveToken()
        const client = new HubClient({
          baseUrl: this.config.hub?.baseUrl,
          repo: this.config.hub?.repo ?? 'default',
          token: token?.value,
        })
        const health = await client.health()
        return { ok: true, detail: `hub revision ${health?.repos ?? '?'}` }
      } catch (error) {
        return { ok: false, detail: error?.message ?? String(error) }
      }
    }
    const token = await this.resolveToken()
    return await remoteHead({
      dir: this.worktreeDir,
      remote: this.remote,
      branch: this.branch,
      token: token?.value,
    })
  }
}

export function defaultPaths(config, env = globalThis.process?.env ?? {}) {
  const home = env.HOME || env.USERPROFILE || ''
  const dshHome = config?.dshHome || env.DSH_HOME || (home ? path.join(home, '.dsh') : '')
  const configuredTree = config?.worktreeDir
  const worktreeDir = configuredTree || (home ? path.join(home, '.dsh-workspace-sync') : '')
  return { dshHome, worktreeDir }
}

export function validatePaths({ dshHome, worktreeDir }) {
  const problems = []
  if (!dshHome) problems.push('the DSH home directory could not be resolved')
  else if (!existsSync(dshHome)) problems.push(`the DSH home directory does not exist: ${dshHome}`)
  if (!worktreeDir) problems.push('the working tree directory could not be resolved')
  else if (dshHome && path.resolve(worktreeDir).startsWith(path.resolve(dshHome) + path.sep)) {
    problems.push('worktreeDir must live outside dshHome, otherwise the mirror would sync itself')
  }
  return problems
}
