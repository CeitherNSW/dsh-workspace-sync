// Verifies that the Client half renders the active locale (the original bug was
// that zh always fell back to English), and that every t() key resolves.
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const src = readFileSync(path.join(here, '..', '..', 'packages', 'client.js'), 'utf8')

function load(activeValue) {
  delete globalThis.__spec
  globalThis.window = { __ModuleLoader__: { load(spec) { globalThis.__spec = spec } } }
  const React = {
    createElement: (type, props, ...kids) => ({ type, props: props || {}, kids }),
    useState: (v) => [v, () => {}],
    useEffect() {},
    useCallback: (f) => f,
  }
  // eslint-disable-next-line no-eval
  eval(src)
  const factory = globalThis.__spec.factory((name) => {
    if (name === 'react') return React
    throw new Error(`unexpected require: ${name}`)
  })
  const regs = []
  let effects = 0
  const dicts = {}
  const ctx = {
    slots: {
      inject(key, cb) { cb() },
      register(opts, comp) { regs.push({ opts, comp }); return () => {} },
    },
    locale: {
      register(ns, id, dict) { dicts[id] = dict; return () => {} },
      getLocale() { return activeValue },
      bind() { return undefined },
    },
    effect(fn) { effects += 1; const d = fn(); if (typeof d === 'function') d() },
  }
  factory.apply(ctx)
  return { regs, dicts, effects }
}

const zh = load({ active: 'zh-CN' })
const en = load({ active: 'en-US' })
const legacy = load({ locale: 'zh-CN' })

const zhLabel = zh.regs[0]?.opts?.label?.()
const enLabel = en.regs[0]?.opts?.label?.()
const legacyLabel = legacy.regs[0]?.opts?.label?.()

const failures = []
if (zhLabel === enLabel) failures.push(`locale not applied: both render "${enLabel}"`)
if (!/工作区同步/.test(String(zhLabel))) failures.push(`zh label not Chinese: ${zhLabel}`)
if (!/Workspace sync/.test(String(enLabel))) failures.push(`en label wrong: ${enLabel}`)
if (String(legacyLabel) !== String(zhLabel)) failures.push(`legacy snapshot shape not tolerated: ${legacyLabel}`)
if (zh.effects < 1) failures.push('the locale registration is not owned by an effect')

const used = [...new Set([...src.matchAll(/t\('([^']+)'\)/g)].map((m) => m[1]))]
const missing = used.filter((key) => !(key in zh.dicts.en) || !(key in zh.dicts.zh))
if (missing.length) failures.push(`untranslated keys: ${missing.join(', ')}`)

const enKeys = Object.keys(zh.dicts.en).sort()
const zhKeys = Object.keys(zh.dicts.zh).sort()
const parity = zhKeys.filter((k) => !enKeys.includes(k)).concat(enKeys.filter((k) => !zhKeys.includes(k)))
if (parity.length) failures.push(`dictionary mismatch: ${parity.join(', ')}`)

console.log(`slots registered: ${zh.regs.length}`)
console.log(`locale keys: en=${enKeys.length} zh=${zhKeys.length}; used=${used.length}`)
console.log(`zh label: ${zhLabel}  |  en label: ${enLabel}`)
if (failures.length) {
  console.error('FAILED:\n  ' + failures.join('\n  '))
  process.exit(1)
}
console.log('locale + dictionary checks: OK')
