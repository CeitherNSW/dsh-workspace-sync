/**
 * sync-core.mjs — incremental mirror engine for dsh-workspace-sync.
 *
 * Pure ESM, Node >= 20 stdlib only (no npm dependencies, no `node:` builtin
 * outside fs/promises, path, crypto, os). This module knows nothing about DSH
 * or about git; it turns a directory tree into a deterministic state snapshot
 * and mirrors that snapshot into a worktree.
 */

import { createHash } from 'node:crypto';
import {
  chmod,
  copyFile,
  mkdir,
  open,
  readFile,
  readdir,
  rm,
  rmdir,
  stat,
  writeFile,
} from 'node:fs/promises';
import { dirname, join, posix } from 'node:path';

/** Manifest format version written by applyToWorktree. */
export const MANIFEST_VERSION = 1;

/** Directory (relative to the worktree root) that holds the sync manifest. */
export const MANIFEST_DIR = '.dsh-sync';

/** File name of the sync manifest inside MANIFEST_DIR. */
export const MANIFEST_NAME = 'manifest.json';

/**
 * Default exclude globs applied unless the caller overrides `ignore`.
 */
export const DEFAULT_IGNORE_PATTERNS = Object.freeze([
  '**/session.lock',
  '**/*.lock',
  '.credentials.yaml',
  '**/.credentials.yaml',
  'cache/**',
  'telemetry/**',
  'attachments/**',
  '**/*.tmp',
  '**/.DS_Store',
  'logs/**',
]);

/**
 * Escape a single glob character class payload.
 * @param {string} ch
 * @returns {string}
 */
function escapeClassChar(ch) {
  return /[\\\]^]/.test(ch) ? `\\${ch}` : ch;
}

/**
 * Translate one glob into an anchored RegExp.
 * `**` matches any number of path segments (including zero), `*` matches
 * within one segment, `?` matches a single character that is not `/`.
 *
 * A pattern containing `/` is anchored at the scanned root; a trailing `/**`
 * also matches the bare directory itself (`cache/**` matches `cache`).
 * @param {string} pattern
 * @returns {RegExp}
 */
function globToRegExp(pattern) {
  // `X/**` must match `X` itself as well as everything beneath it.
  let source = pattern;
  let suffix = '';
  if (source.endsWith('/**')) {
    source = source.slice(0, -3);
    suffix = '(?:/.*)?';
  }
  let out = '';
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '*') {
      const isDouble = source[i + 1] === '*';
      if (isDouble) {
        while (source[i + 1] === '*') i += 1;
        if (source[i + 1] === '/') {
          // `**/` — zero or more complete segments.
          i += 1;
          out += '(?:[^/]+/)*';
        } else {
          // Bare `**` — anything, including `/`.
          out += '.*';
        }
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else if (ch === '[') {
      const close = source.indexOf(']', i + 1);
      if (close === -1) {
        out += '\\[';
      } else {
        let body = source.slice(i + 1, close);
        if (body.startsWith('!')) body = `^${body.slice(1)}`;
        else if (body.startsWith('^')) body = `\\${body}`;
        body = body
          .split('')
          .map(escapeClassChar)
          .join('');
        out += `[${body}]`;
        i = close;
      }
    } else {
      out += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${out}${suffix}$`);
}

/**
 * Normalize user input into the matcher form consumed by
 * {@link matchesAny}. Accepts glob strings and RegExp, trims stray
 * leading `./` and `/`, and drops empty entries.
 *
 * @param {Iterable<string|RegExp>|undefined} patterns
 * @returns {RegExp[]}
 */
export function parsePatterns(patterns) {
  if (patterns === undefined || patterns === null) return [];
  const list = typeof patterns === 'string' ? [patterns] : Array.from(patterns);
  const compiled = [];
  for (const raw of list) {
    if (raw instanceof RegExp) {
      compiled.push(raw);
      continue;
    }
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (trimmed === '') continue;
    let normalized = trimmed.replace(/\\/g, '/');
    while (normalized.startsWith('./')) normalized = normalized.slice(2);
    while (normalized.startsWith('/')) normalized = normalized.slice(1);
    if (normalized === '' || normalized === '.') continue;
    compiled.push(globToRegExp(normalized));
  }
  return compiled;
}

/**
 * Strip a trailing slash and convert to POSIX separators.
 * @param {string} relPath
 * @returns {string}
 */
function toPosix(relPath) {
  const text = String(relPath).replace(/\\/g, '/');
  return text.endsWith('/') ? text.slice(0, -1) : text;
}

/**
 * True when `relPath` matches any of `patterns`. Compiled patterns produced
 * by {@link parsePatterns} are preferred; raw glob strings and RegExp are
 * accepted too. A pattern without `/` matches a basename at any depth.
 *
 * @param {string} relPath
 * @param {Iterable<string|RegExp>|undefined} patterns
 * @returns {boolean}
 */
export function matchesAny(relPath, patterns) {
  if (!patterns) return false;
  const list = typeof patterns === 'string' || patterns instanceof RegExp
    ? [patterns]
    : Array.from(patterns);
  if (list.length === 0) return false;
  const normalized = toPosix(relPath);
  if (normalized === '') return false;
  const base = posix.basename(normalized);
  for (const pattern of list) {
    if (pattern instanceof RegExp) {
      pattern.lastIndex = 0;
      if (pattern.test(normalized)) return true;
      pattern.lastIndex = 0;
      if (pattern.test(base)) return true;
      continue;
    }
    if (typeof pattern !== 'string') continue;
    // Raw glob support (and a cheap fast path for parsed patterns).
    const compiled = parsePatterns([pattern]);
    for (const one of compiled) {
      one.lastIndex = 0;
      if (one.test(normalized)) return true;
      one.lastIndex = 0;
      if (one.test(base)) return true;
    }
  }
  return false;
}

/**
 * sha256 hex digest of a buffer.
 * @param {Buffer|Uint8Array|string} data
 * @returns {string}
 */
export function hashBuffer(data) {
  return createHash('sha256').update(data).digest('hex');
}

/** @param {string} p @returns {Promise<boolean>} */
async function pathExists(p) {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * Read the whole file without relying on fh.stat().size (procfs and friends).
 * @param {string} filePath
 * @returns {Promise<Buffer>}
 */
async function readFileBuffer(filePath) {
  const handle = await open(filePath, 'r');
  try {
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

/**
 * Hash a file's contents, streaming when it is large.
 * @param {string} filePath
 * @param {number} size
 * @returns {Promise<string>}
 */
async function hashFile(filePath, size) {
  const STREAM_THRESHOLD = 8 * 1024 * 1024;
  if (!(size > STREAM_THRESHOLD)) {
    return hashBuffer(await readFileBuffer(filePath));
  }
  const handle = await open(filePath, 'r');
  try {
    const hasher = createHash('sha256');
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (bytesRead <= 0) break;
      hasher.update(buffer.subarray(0, bytesRead));
    }
    return hasher.digest('hex');
  } finally {
    await handle.close();
  }
}

/**
 * Remove a directory tree, ignoring errors.
 * @param {string} dir
 */
async function removeTree(dir) {
  try {
    await rm(dir, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
}

/**
 * Recursively remove directories left empty by a deletion pass.
 * @param {string} dir
 * @returns {Promise<boolean>} true when `dir` ended up removed
 */
async function pruneEmptyDirs(dir) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return false;
  }
  let empty = true;
  for (const entry of entries) {
    if (entry.isDirectory()) {
      const childEmpty = await pruneEmptyDirs(join(dir, entry.name));
      if (!childEmpty) empty = false;
    } else {
      empty = false;
    }
  }
  if (!empty) return false;
  try {
    await rmdir(dir);
    return true;
  } catch {
    return false;
  }
}

/**
 * Extract a relative path from a possibly absolute manifest entry.
 * @param {string} key
 * @param {string|undefined} rootDir
 * @returns {string|null}
 */
function relFromEntry(key, rootDir) {
  if (typeof key !== 'string' || key === '') return null;
  const normalized = toPosix(key);
  if (rootDir === undefined || rootDir === null) {
    return normalized.startsWith('/') ? null : normalized;
  }
  const rootPosix = toPosix(String(rootDir).replace(/\/+$/, ''));
  if (normalized === rootPosix) return '';
  if (normalized.startsWith(`${rootPosix}/`)) return normalized.slice(rootPosix.length + 1);
  if (normalized.startsWith('/')) return null;
  return normalized;
}

/**
 * Normalize a manifest file map to `Record<relPath, {size, mtimeMs, hash, mode?}>`.
 * Tolerates the two plausible on-disk shapes: relative keys (written by this
 * module) and absolute keys (written by an older revision of the Host plugin).
 *
 * @param {any} manifest
 * @param {string|undefined} [rootDir]
 * @returns {Record<string, {size:number,mtimeMs:number,hash:string,mode:number}>}
 */
export function normalizeManifestFiles(manifest, rootDir) {
  /** @type {Record<string, any>} */
  const files = {};
  const source = manifest && typeof manifest.files === 'object' && manifest.files !== null
    ? manifest.files
    : {};
  for (const [key, value] of Object.entries(source)) {
    const rel = relFromEntry(key, rootDir);
    if (!rel) continue;
    if (!value || typeof value !== 'object') continue;
    files[rel] = {
      size: typeof value.size === 'number' ? value.size : 0,
      mtimeMs: typeof value.mtimeMs === 'number' ? value.mtimeMs : 0,
      hash: typeof value.hash === 'string' ? value.hash : '',
      mode: typeof value.mode === 'number' ? value.mode : 0o644,
    };
  }
  return files;
}

/**
 * Scan `rootDir` and build a deterministic state snapshot.
 *
 * @param {string} rootDir
 * @param {{ ignore?: string[], maxFileBytes?: number, deviceId?: string, extensions?: string[] }} [options]
 */
export async function buildState(rootDir, options = {}) {
  const opts = options ?? {};
  const root = String(rootDir);
  const ignore = parsePatterns(opts.ignore ?? DEFAULT_IGNORE_PATTERNS);
  const maxFileBytes = Number.isFinite(opts.maxFileBytes) && opts.maxFileBytes >= 0
    ? opts.maxFileBytes
    : Infinity;
  const extensions = Array.isArray(opts.extensions) && opts.extensions.length > 0
    ? opts.extensions.map((ext) => (String(ext).startsWith('.') ? String(ext) : `.${ext}`))
    : null;

  /** @type {Record<string, {size:number,mtimeMs:number,hash:string,mode:number}>} */
  const files = {};
  /** @type {{scanned:number,included:number,ignored:number,bytes:number}} */
  const stats = { scanned: 0, included: 0, ignored: 0, bytes: 0 };

  /**
   * @param {string} absDir
   * @param {string} relDir POSIX, '' at the root
   */
  const walk = async (absDir, relDir) => {
    let entries = [];
    try {
      entries = await readdir(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const abs = join(absDir, entry.name);
      const rel = relDir === '' ? entry.name : `${relDir}/${entry.name}`;
      // `scanned` counts every directory entry examined; `included` counts the
      // files recorded in the state, `ignored` counts everything excluded.
      stats.scanned += 1;
      if (entry.isSymbolicLink()) {
        // Never follow a symlink: not into the root, not out of it.
        stats.ignored += 1;
        continue;
      }
      if (entry.isDirectory()) {
        if (matchesAny(rel, ignore)) {
          stats.ignored += 1;
          continue;
        }
        await walk(abs, rel);
        continue;
      }
      if (!entry.isFile()) {
        stats.ignored += 1;
        continue;
      }
      if (matchesAny(rel, ignore)) {
        stats.ignored += 1;
        continue;
      }
      if (extensions !== null) {
        const dot = entry.name.lastIndexOf('.');
        const ext = dot === -1 ? '' : entry.name.slice(dot);
        if (!extensions.includes(ext)) {
          stats.ignored += 1;
          continue;
        }
      }
      let info;
      try {
        info = await stat(abs);
      } catch {
        stats.ignored += 1;
        continue;
      }
      const size = info.size;
      if (Number.isFinite(maxFileBytes) && size > maxFileBytes) {
        stats.ignored += 1;
        continue;
      }
      let hash;
      try {
        hash = await hashFile(abs, size);
      } catch {
        stats.ignored += 1;
        continue;
      }
      files[rel] = {
        size,
        mtimeMs: info.mtimeMs,
        hash,
        mode: info.mode & 0o7777,
      };
      stats.included += 1;
      stats.bytes += size;
    }
  };

  let rootInfo = null;
  try {
    rootInfo = await stat(root);
  } catch {
    rootInfo = null;
  }
  if (!rootInfo || !rootInfo.isDirectory()) {
    return {
      root,
      generatedAt: new Date().toISOString(),
      deviceId: opts.deviceId ?? '',
      files: {},
      stats,
    };
  }

  await walk(root, '');

  /** @type {Record<string, {size:number,mtimeMs:number,hash:string,mode:number}>} */
  const sortedFiles = {};
  for (const key of Object.keys(files).sort()) sortedFiles[key] = files[key];

  return {
    root,
    generatedAt: new Date().toISOString(),
    deviceId: opts.deviceId ?? '',
    files: sortedFiles,
    stats,
  };
}

/**
 * Manifest location for a given worktree data directory. The manifest lives
 * at `<worktreeDataDir>/../.dsh-sync/manifest.json`.
 * @param {string} worktreeDataDir
 * @returns {{ root: string, dir: string, file: string }}
 */
export function manifestPaths(worktreeDataDir) {
  const root = dirname(String(worktreeDataDir));
  const dir = join(root, MANIFEST_DIR);
  return { root, dir, file: join(dir, MANIFEST_NAME) };
}

/**
 * Read the sync manifest for a worktree root.
 * @param {string} worktreeRoot
 * @returns {Promise<any|undefined>}
 */
export async function readManifest(worktreeRoot) {
  const file = join(String(worktreeRoot), MANIFEST_DIR, MANIFEST_NAME);
  try {
    const raw = await readFile(file, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

/**
 * Mirror `state.files` into `worktreeDataDir`.
 *
 * Copy/delete decisions are manifest-driven when a manifest exists:
 *  - new path not in the manifest          -> copied
 *  - hash differs from the manifest        -> updated
 *  - hash equal to the manifest            -> unchanged (file is never stat'd)
 *  - manifest entry missing on disk        -> copied
 * When no manifest exists, the destination is hashed only if its size or
 * mtime differ from the state entry.
 *
 * @param {{files?: Record<string, {size?:number,mtimeMs?:number,hash?:string,mode?:number}>, deviceId?: string, generatedAt?: string}} state
 * @param {string} rootDir
 * @param {string} worktreeDataDir
 * @param {any} [options]
 */
export async function applyToWorktree(state, rootDir, worktreeDataDir, options = {}) {
  const root = String(rootDir);
  const dataDir = String(worktreeDataDir);
  const { root: worktreeRoot, dir: manifestDir, file: manifestFile } = manifestPaths(dataDir);
  const files = state && typeof state.files === 'object' && state.files !== null
    ? state.files
    : {};

  const previousManifest = await readManifest(worktreeRoot);
  const manifestFiles = previousManifest
    ? normalizeManifestFiles(previousManifest, root)
    : null;

  /** @type {string[]} */ const copied = [];
  /** @type {string[]} */ const updated = [];
  /** @type {string[]} */ const deleted = [];
  let unchanged = 0;
  let bytesWritten = 0;

  const relKeys = Object.keys(files).sort();

  for (const rel of relKeys) {
    const entry = files[rel] ?? {};
    const dest = join(dataDir, ...rel.split('/'));
    const hash = typeof entry.hash === 'string' ? entry.hash : '';
    let action = null;

    if (manifestFiles) {
      const prev = manifestFiles[rel];
      if (prev !== undefined && prev.hash === hash) {
        // ALWAYS trust the manifest hash when the manifest exists.
        let exists = true;
        try {
          await stat(dest);
        } catch {
          exists = false;
        }
        if (exists) {
          unchanged += 1;
          continue;
        }
        action = 'copied';
      } else {
        action = prev === undefined ? 'copied' : 'updated';
      }
    } else {
      let destInfo = null;
      try {
        destInfo = await stat(dest);
      } catch {
        destInfo = null;
      }
      if (destInfo && destInfo.isFile()
        && destInfo.size === (typeof entry.size === 'number' ? entry.size : -1)
        && Math.abs(destInfo.mtimeMs - (typeof entry.mtimeMs === 'number' ? entry.mtimeMs : NaN)) < 1) {
        unchanged += 1;
        continue;
      }
      if (!destInfo) {
        action = 'copied';
      } else {
        let destHash = null;
        try {
          destHash = await hashFile(dest, destInfo.size);
        } catch {
          destHash = null;
        }
        if (destHash !== null && destHash === hash) {
          unchanged += 1;
          continue;
        }
        action = 'updated';
      }
    }

    await mkdir(dirname(dest), { recursive: true });
    try {
      await copyFile(join(root, ...rel.split('/')), dest);
    } catch (error) {
      throw new Error(`failed to copy ${rel}: ${error && error.message ? error.message : error}`);
    }
    if (typeof entry.mode === 'number' && entry.mode > 0) {
      try {
        await chmod(dest, entry.mode);
      } catch {
        /* mode is advisory */
      }
    }
    if (action === 'copied') copied.push(rel);
    else updated.push(rel);
    bytesWritten += typeof entry.size === 'number' ? entry.size : 0;
  }

  // Deletions: anything under the data dir that the state no longer lists.
  const manifestIgnore = parsePatterns([`${MANIFEST_DIR}/**`]);
  const collect = async (absDir, relDir) => {
    let entries = [];
    try {
      entries = await readdir(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const abs = join(absDir, entry.name);
      const rel = relDir === '' ? entry.name : `${relDir}/${entry.name}`;
      if (entry.isDirectory()) {
        if (rel === MANIFEST_DIR || matchesAny(rel, manifestIgnore)) continue;
        await collect(abs, rel);
        continue;
      }
      if (matchesAny(rel, manifestIgnore)) continue;
      if (Object.prototype.hasOwnProperty.call(files, rel)) continue;
      // Only remove files this device previously owned. A shared branch can
      // hold another device's mirrored files, and those are not ours to delete:
      // without this check one machine's sync erases every other machine's data.
      const owned = manifestFiles !== null && Object.prototype.hasOwnProperty.call(manifestFiles, rel);
      if (!owned) continue;
      try {
        await rm(abs, { force: true });
        deleted.push(rel);
      } catch {
        /* best effort */
      }
    }
  };
  if (await pathExists(dataDir)) {
    await collect(dataDir, '');
    await pruneEmptyDirs(dataDir);
  }

  const manifest = {
    version: MANIFEST_VERSION,
    deviceId: state && typeof state.deviceId === 'string' ? state.deviceId : '',
    generatedAt: state && typeof state.generatedAt === 'string'
      ? state.generatedAt
      : new Date().toISOString(),
    files: {},
  };
  for (const rel of relKeys) {
    const entry = files[rel] ?? {};
    manifest.files[rel] = {
      size: typeof entry.size === 'number' ? entry.size : 0,
      mtimeMs: typeof entry.mtimeMs === 'number' ? entry.mtimeMs : 0,
      hash: typeof entry.hash === 'string' ? entry.hash : '',
      mode: typeof entry.mode === 'number' ? entry.mode : 0o644,
    };
  }
  await mkdir(manifestDir, { recursive: true });
  await writeFile(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

  copied.sort();
  updated.sort();
  deleted.sort();
  return { copied, updated, deleted, unchanged, bytesWritten };
}

/**
 * Pure diff of two file maps, used for status display.
 * `bytes` is included per entry when both sides provide it.
 *
 * @param {Record<string, any>|undefined|null} previous
 * @param {Record<string, any>|undefined|null} next
 */
export function planSync(previous, next) {
  const prevFiles = previous && typeof previous.files === 'object' && previous.files !== null
    ? previous.files
    : (previous && typeof previous === 'object' && !Array.isArray(previous) ? previous : {});
  const nextFiles = next && typeof next.files === 'object' && next.files !== null
    ? next.files
    : (next && typeof next === 'object' && !Array.isArray(next) ? next : {});

  /** @type {string[]} */ const added = [];
  /** @type {string[]} */ const changed = [];
  /** @type {string[]} */ const removed = [];
  let unchanged = 0;

  for (const key of Object.keys(nextFiles)) {
    const after = nextFiles[key] ?? {};
    const before = prevFiles[key];
    if (before === undefined) {
      added.push(key);
      continue;
    }
    const beforeHash = typeof before.hash === 'string' ? before.hash : '';
    const afterHash = typeof after.hash === 'string' ? after.hash : '';
    const hashDiffers = beforeHash !== afterHash;
    const metaDiffers = before.size !== after.size || before.mtimeMs !== after.mtimeMs;
    if (hashDiffers || (beforeHash === '' && afterHash === '' && metaDiffers)) {
      changed.push(key);
    } else {
      unchanged += 1;
    }
  }
  for (const key of Object.keys(prevFiles)) {
    if (!Object.prototype.hasOwnProperty.call(nextFiles, key)) removed.push(key);
  }

  added.sort();
  changed.sort();
  removed.sort();
  return { added, changed, removed, unchanged };
}

/**
 * Stable, human-readable state summary (kept for callers that want counts
 * without recomputing from `files`).
 * @param {any} state
 */
export function summarizeState(state) {
  const files = state && typeof state.files === 'object' && state.files !== null ? state.files : {};
  const paths = Object.keys(files);
  let bytes = 0;
  for (const rel of paths) bytes += Number(files[rel]?.size) || 0;
  return { count: paths.length, bytes };
}

/** Exported for tests and for reuse by the Host plugin. */
export const __internal = {
  globToRegExp,
  readFileBuffer,
  removeTree,
  pruneEmptyDirs,
  toPosix,
};
