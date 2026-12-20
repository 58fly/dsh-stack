/**
 * Unit checks for ../preset/skill-i18n.mjs — run with any Node >= 22:
 *   node test/skill-i18n.test.mjs
 *
 * They drive the plugin through the real contract (fake `ctx.on` / `ctx.effect`
 * / `ctx.skills.register`) and assert the description language switching:
 * - mode zh → Chinese descriptions win;
 * - mode en → English descriptions win (no override registered);
 * - mode auto follows locale preference (zh→Chinese, otherwise English);
 * - settings change emits a re-sync on auto mode;
 * - dispose / effect teardown unregisters the runtime skills.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const presetDir = path.dirname(fileURLToPath(import.meta.url)) + '/../preset'
const mod = await import(new URL('../preset/skill-i18n.mjs', import.meta.url).href)

const skillsDir = path.join(presetDir, 'skills')
const skills = fs.readdirSync(skillsDir).filter((d) => d.startsWith('st-'))

let passed = 0
const check = (label, fn) => { fn(); console.log('  ok  ' + label); passed++ }

function makeContext(preference) {
  const handlers = new Map()
  const effects = []
  const disposers = []
  const registrations = []
  const warnings = []
  let settingsNs = 'locale'
  let settingsValue = preference === undefined ? {} : { preference }
  const ctx = {
    on(name, handler) { handlers.set(name, handler) },
    logger: { warn: (m) => warnings.push(m) },
    effect(fn, label) { effects.push(label); const disposer = fn(); if (disposer) disposers.push(disposer); return disposer },
    get(name) {
      assert.equal(name, 'settings')
      return {
        describe() {
          return [{ ns: settingsNs, value: settingsValue }]
        },
      }
    },
    skills: {
      register(skill) {
        registrations.push(skill)
        return () => { registrations.splice(registrations.indexOf(skill), 1) }
      },
    },
  }
  const setPreference = (pref) => { settingsValue = pref === undefined ? {} : { preference: pref } }
  return {
    ctx, handlers, effects, disposers, registrations, warnings, setPreference,
    emit(name, ...args) { handlers.get(name)?.(...args) },
  }
}

check('loadSkills 覆盖 29 个技能且每个都带中文描述', () => {
  const loaded = mod.loadSkills()
  assert.equal(loaded.length, 29)
  assert.deepEqual(
    loaded.map((s) => s.name).sort(),
    skills.sort(),
  )
  for (const skill of loaded) {
    assert.ok(skill.content.length > 10, skill.name)
    assert.equal(skill.description, mod.ZH_DESCRIPTIONS[skill.name])
  }
})

check('mode zh 注册 29 个中文覆盖技能', () => {
  const run = makeContext()
  mod.apply(run.ctx, { mode: 'zh' })
  assert.equal(run.registrations.length, 29)
  assert.equal(run.registrations[0].name, skills.find((s) => s === 'st-adopt') || 'st-adopt')
  for (const skill of run.registrations) {
    assert.match(skill.description, /[一-鿿]/u, skill.name)
    assert.equal(skill.description, mod.ZH_DESCRIPTIONS[skill.name])
  }
})

check('mode en 不注册任何覆盖', () => {
  const run = makeContext()
  mod.apply(run.ctx, { mode: 'en' })
  assert.equal(run.registrations.length, 0)
})

check('mode auto + zh preference 注册中文', () => {
  const run = makeContext('zh')
  mod.apply(run.ctx, { mode: 'auto' })
  assert.equal(run.registrations.length, 29)
  assert.match(run.registrations[0].description, /[一-鿿]/u)
})

check('mode auto + en preference 不注册', () => {
  const run = makeContext('en')
  mod.apply(run.ctx, { mode: 'auto' })
  assert.equal(run.registrations.length, 0)
})

check('mode auto 无 preference 不注册（回退英文）', () => {
  const run = makeContext(undefined)
  mod.apply(run.ctx, { mode: 'auto' })
  assert.equal(run.registrations.length, 0)
})

check('auto 模式设置变更触发重新对账', () => {
  const run = makeContext('en')
  mod.apply(run.ctx, { mode: 'auto' })
  assert.equal(run.registrations.length, 0)
  // 用户把偏好切到 zh：settings/document-updated 应重新 sync 出中文覆盖
  run.setPreference('zh')
  run.emit('settings/document-updated', 'locale', 1)
  assert.equal(run.registrations.length, 29)
  assert.match(run.registrations[0].description, /[一-鿿]/u)
  // 切回英文：同样重算
  run.setPreference('en')
  run.emit('settings/document-updated', 'locale', 2)
  assert.equal(run.registrations.length, 0)
})

check('非 locale 设置变更不触发对账', () => {
  const run = makeContext('en')
  mod.apply(run.ctx, { mode: 'auto' })
  run.emit('settings/document-updated', 'other-plugin', 1)
  assert.equal(run.registrations.length, 0)
})

check('销毁时撤销注册并清空回调', () => {
  const run = makeContext('zh')
  mod.apply(run.ctx, { mode: 'auto' })
  assert.equal(run.registrations.length, 29)
  // 宿主 effect/dispose 回调
  run.effects.forEach((label) => { assert.match(label, /skill-i18n/) })
  const disposer = run.disposers[0]
  assert.equal(typeof disposer, 'function')
  disposer()
  assert.equal(run.registrations.length, 0)
})

check('未设置 mode 时默认 auto 跟随偏好', () => {
  const run = makeContext('zh')
  mod.apply(run.ctx, {})
  assert.equal(run.registrations.length, 29)
})

check('未知 mode 值回退为 auto 且不抛错', () => {
  const run = makeContext('en')
  mod.apply(run.ctx, { mode: 'bogus' })
  assert.equal(run.registrations.length, 0)
})

console.log(`\n${passed} checks passed`)
