/**
 * skill-i18n — 让 29 个 st-* 技能的目录描述跟随宿主语言。
 *
 * ## 它修的是什么
 *
 * 29 个技能的 SKILL.md frontmatter `description` 是英文原文（按上游约定逐字
 * 镜像，不改）。宿主把它原样透传到两处用户可见的地方：
 *
 *   - 输入框 `/` 技能菜单（dsh-client-ui-skill 的 skills.list RPC）；
 *   - 模型侧的 skill catalog（dsh-tool-skill 的 `- \`name\`: description`）。
 *
 * 宿主没有技能描述的本地化字段，前端也没有翻译通道。本插件在宿主侧用
 * `ctx.skills.register()` 注册同名的 runtime 技能（rank 250，压过 filesystem
 * 技能根 rank 300），把中文描述顶上去；正文从一个字节不改的 SKILL.md 读取，
 * 所以技能行为和原来完全一致，只有目录里那一行描述换了语言。
 *
 * ## 语言怎么来
 *
 * 复用宿主已有的语言设置（设置页里的 Language 行，写在 `locale.preference`），
 * 不新造一个设置页：
 *
 *   - mode = zh   → 一律中文；
 *   - mode = en   → 不注册，直接用 SKILL.md 的英文原文；
 *   - mode = auto（默认）→ 先读 locale.preference，缺席时读系统区域（Node Intl），
 *     任一个以 zh 开头就用中文，否则用英文。
 *
 * 没有显式偏好时 locale.preference 缺席（宿主此时跟随浏览器）；宿主侧读不到
 * 浏览器语言，但能读操作系统的区域设置（`Intl` 跟随 OS locale）。两者都读不到
 * 或都不是中文时退化成英文——安全降级，英文原文永远在 SKILL.md 里。
 * 用户显式选中文后，描述即变中文。
 *
 * 切换语言后 `settings/document-updated` 会触发本插件重新对账：先撤掉上一次
 * 注册的 runtime 技能，再按新语言注册，不需要重启。
 *
 * ## 边界
 *
 * - 只覆盖本包 preset/skills 下真实存在的 29 个技能；SKILL.md 一个字节不改。
 * - 英文模式不注册任何技能，全部回落 SKILL.md，零运行时开销。
 * - 任何读盘/注册失败只 warn 一次，绝不抛错——一个 i18n 插件不该让预设 broken。
 */

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

/** Cordis 插件名，用于 loader 诊断。 */
export const name = 'st-stack-skill-i18n'

/** 技能根目录：从本模块 URL 推导，link: 安装时也能指对。 */
const SKILLS_DIR = fileURLToPath(new URL('./skills', import.meta.url))

/** 三种模式；缺省 auto（跟随宿主语言）。 */
const MODES = new Set(['auto', 'zh', 'en'])

/**
 * 29 条中文目录描述。键是技能名，值是注入 catalog 的 description。
 * 保留 `/st-xxx` 触发词与「何时用」条件，长度均低于 catalogDescriptionMaxLength(400)。
 * 英文原文始终留在 SKILL.md，这里只是中文视图。
 */
export const ZH_DESCRIPTIONS = {
  'st-adopt': '接手现有的 PR、分支或 agent 会话线程，完成其原始目标，同时保留最初贡献者的功劳。当用户说接手、采用、捡起或完成这个 PR，或输入 /st-adopt 时使用。',
  'st-best-of-n': '对同一任务并行跑 N 次独立尝试，挑最强的一份做基底，再把其余尝试里最好的部分嫁接进去。当一次尝试可能把非平凡产物做偏，或输入 /st-best-of-n、「试几个版本」「best of 3」时使用。',
  'st-blast-radius': '找出一次改动可能在其 diff 之外破坏什么，再用真实代码跑一遍证明关键的安全事实。在发布有风险或不可信的改动前，或针对「这会破坏什么」「X 的影响范围」、/st-blast-radius 时使用。',
  'st-blueprint': '先设计类型、函数签名和模块布局，就这个形状达成一致，再照着实现。当工作非平凡、直接开写会锁死错误结构，或输入 /st-blueprint、「先设计这个」「架构一下」时使用。',
  'st-catchup': '用通俗语言简短汇报自用户上条消息以来发生了什么，接着列出所有还在等他决策的事项。当用户经历长时间或无人值守运行后回来、问「我们到哪了」「我错过了什么」，或输入 /st-catchup 时使用。',
  'st-context-reset': '为长任务维护一份 PROGRESS.md；上下文变长或变陈旧时，迁移到只读该文件的新会话或子 agent。当任务跨多个步骤或会话、模型开始重复自己、忘记早先事实、重试旧修法，或上下文窗口超过约一半时，用 /st-context-reset。',
  'st-design': '构建有清晰视觉方向的前端，而不是千篇一律的 AI 风格。当创建新页面、应用界面或组件，或重做看起来模板化的界面时使用。用 /st-design 运行。',
  'st-design-audit': '用基于证据的评分评审现有 UI，然后修复影响最大的问题。当页面或应用界面显得通用、杂乱或半成品，或在发布 UI 工作前使用。用 /st-design-audit 运行。',
  'st-explain': '用普通人能看懂的直白语言，解释一段代码如何工作、为什么这样构建、意味着什么。用于「X 怎么工作」「为什么是这样」「教教我这个」、上手某个子系统，或 /st-explain。',
  'st-help': '为任务挑选合适的 deepseek-stack 技能，并解释这套技能包如何组织。当用户问该用哪个技能、这个包包含什么，或输入 /st-help 时使用。',
  'st-jury': '让两三个不同模型或提供商独立评审一次改动，并循环修复直到它们达成一致。当用户说 jury、评审团、第二意见、问问其他模型，或 /st-jury 时使用。',
  'st-ledger': '在长时间或无人值守运行中维护一份「每行一个决策」的日志，并在每一步前重读它，让运行不偏离目标。用于多阶段或自治工作、人类稍后会审阅的工作，或 /st-ledger。',
  'st-lessons': '找出 agent 在本仓库反复犯的错误，把每条变成阻止它的结构，优先用类型、其次 lint、再其次测试、最后文档，并做一次会话末反思。在用户纠正后、同一修法出现两次、长会话结束时，或 /st-lessons 时使用。',
  'st-mode': 'DeepSeek agent 的常驻工作方式：复述任务、改前先读、小步验证、完成前给证据、精简上下文、简短汇报。在开始任何编码任务、用户输入 /st-mode，或工作开始跑偏时使用。',
  'st-plan-loop': '写一份带每步验收检查的编号计划，用全新视角批判一次，修订，然后一次执行一步。当任务涉及多个文件、范围不清，或之前因漏步骤失败时使用。用 /st-plan-loop 调用。',
  'st-pr': '为当前分支提交一份简短清晰的 pull request。当用户要求开、提交或创建 PR，或说 /st-pr 时使用。',
  'st-pr-comments': '代表用户格式化并发布 agent 写的 GitHub 评论，标注清楚归属且不泄露密钥。每当发布 PR 评论、评审回复或驳回理由，或 /st-pr-comments 时使用。',
  'st-principles': '紧凑的工程原则，覆盖设计、调试、验证和委派，每条都带触发条件。在选择结构或类型、控制 diff 大小、调试、写测试，或用户输入 /st-principles 时使用。',
  'st-ready': '运行完整的 st-ship 流程，但停在 PR 已可供人类合并的状态，绝不自行合并。当用户说准备好、做到可合并、合并前停下，或 /st-ready 时使用。',
  'st-review-loop': '让作者和全新上下文的评审者围绕当前改动循环，直到双方都认为正确，最多四轮。在提交 PR 前后，或用户说 review loop、找人评审、/st-review-loop 时使用。',
  'st-revive': '通过检查旧 PR 的想法是否仍契合当前代码让它跟上进度，然后变基、重构或建议关闭。当被要求变基、刷新、更新或复活一个陈旧 PR，或 /st-revive 时使用。',
  'st-sharpen': '复述用户目标，把任务做深而非做大，重写提示词，并可选择攻击计划找出弱点。在开始模糊或高风险工作前，或针对「打磨这个」「我到底在问什么」「压力测试这个计划」、/st-sharpen 时使用。',
  'st-ship': '无人监督地把一次改动从代码一路做到合并的 PR：构建、证明、评审、提交 PR、跟踪并合并。当用户说 ship it、一路做完、绿灯就合并，或 /st-ship 时使用。',
  'st-swarm': '把 N 个并行 worker 分派到任务分片或方案竞赛上，收集每个结果，返回一份有证据支撑的报告。用于广覆盖、审计、方案竞赛或探索，或 /st-swarm、「分给多个 worker 做」。',
  'st-tdd': '先写一个因正确原因而失败的聚焦测试来修 bug，再做最小的改动让它通过。当用户要求 TDD 或回归测试、bug 有廉价的本地测试目标，或 /st-tdd 时使用。',
  'st-unslop': '清除散文和代码注释里的 AI 写作痕迹，改写成直白、具体的英文。在写或改回复、文档、README、PR 描述、提交信息或注释，或用户输入 /st-unslop 时使用。',
  'st-unstick': '跳出重复失败：点明所有失败修法背后的共同假设，直接测试它，列出另外三种方法，选一个，必要时干净重启。当同一错误在两次修复后重现、发现自己在重试小变体，或 /st-unstick 时使用。',
  'st-verify-loop': '编辑、真实验证、读真实错误、修根因、重跑，直到验证通过或到达上限。当改动的代码有测试、类型检查、构建或可运行应用，或在宣称任何修复有效前，用 /st-verify-loop。',
  'st-watch-pr': '跟踪一个 PR 的 CI 和评审，修复真实发现的问题，在就绪、合并或受阻时停下。当用户要求跟踪、监控或照看 PR，或 /st-watch-pr 时使用。',
}

/** 从 SKILL.md 取 frontmatter 之后、去掉首尾空白的正文。 */
function skillBody(text) {
  const end = text.indexOf('\n---', 3)
  return end < 0 ? '' : text.slice(end + 4).trim()
}

/**
 * 读 preset/skills 下所有技能，返回 [{ name, description, content, resourceBase }]。
 * 只收 frontmatter 里 name 与目录名一致、且 ZH 表里有翻译的技能，避免覆盖别的技能。
 */
export function loadSkills() {
  const out = []
  if (!existsSync(SKILLS_DIR)) return out
  for (const entry of readdirSync(SKILLS_DIR, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const name = entry.name
    if (!Object.hasOwn(ZH_DESCRIPTIONS, name)) continue
    const file = join(SKILLS_DIR, name, 'SKILL.md')
    if (!existsSync(file)) continue
    const text = readFileSync(file, 'utf8')
    if (!text.startsWith('---')) continue
    const fmName = text.match(/^name:\s*(.+)$/m)?.[1]?.trim().replace(/^["'](.*)["']$/, '$1')
    if (fmName !== name) continue
    const dir = join(SKILLS_DIR, name)
    const hasResources = readdirSync(dir, { withFileTypes: true }).some(child => child.isDirectory())
    out.push({
      name,
      description: ZH_DESCRIPTIONS[name],
      content: skillBody(text),
      source: 'st-stack-skill-i18n',
      // st-watch-pr 等带 scripts/ 的技能需要资源基址，否则 openReference 失效。
      ...(hasResources ? { resourceBase: { kind: 'directory', path: dir } } : {}),
    })
  }
  return out
}

/** 读系统区域设置（Node 的 Intl 跟随操作系统语言）；读不到返回 undefined。 */
function readSystemLocale() {
  try {
    const locale = Intl.DateTimeFormat().resolvedOptions().locale
    return typeof locale === 'string' && locale.length > 0 ? locale : undefined
  } catch {
    return undefined
  }
}

/** 判定当前是否该用中文。mode 显式优先，auto 时偏好优先、系统区域兜底。 */
export function resolveChinese(mode, preference, systemLocale = readSystemLocale()) {
  if (mode === 'zh') return true
  if (mode === 'en') return false
  // auto：用户显式设过偏好就只认它（设成 en/ja 等就不该被系统区域拉回中文）；
  // 偏好缺席时（宿主此时跟随浏览器）才读系统区域。zh/zh-CN/zh-Hans 都算中文。
  if (typeof preference === 'string' && preference.trim().length > 0) {
    return /^zh(?:[-_]|$)/i.test(preference.trim())
  }
  return typeof systemLocale === 'string' && /^zh(?:[-_]|$)/i.test(systemLocale.trim())
}

/** 从宿主 settings 服务读 locale.preference；读不到返回 undefined。 */
function readLocalePreference(ctx) {
  try {
    const settings = ctx.get('settings')
    if (settings === undefined || typeof settings.describe !== 'function') return undefined
    const locale = settings.describe().find(row => row.ns === 'locale')
    if (locale === undefined || locale.value === null || typeof locale.value !== 'object') return undefined
    return locale.value.preference
  } catch {
    return undefined
  }
}

export function apply(ctx, config = {}) {
  const mode = MODES.has(config?.mode) ? config.mode : 'auto'
  let registered = []
  let warned = false
  const warnOnce = (message) => {
    if (warned) return
    warned = true
    try { ctx.logger.warn(message) } catch { /* 日志不可用时静默 */ }
  }

  /** 撤掉上一次的注册。 */
  const clear = () => {
    for (const dispose of registered) {
      try { dispose() } catch { /* disposer 失败不阻断切换 */ }
    }
    registered = []
  }

  /** 按当前语言对账一次。 */
  const sync = () => {
    const zh = resolveChinese(mode, readLocalePreference(ctx))
    clear()
    if (!zh) return // 英文直接用 SKILL.md 原文，不注册任何东西
    try {
      for (const skill of loadSkills()) {
        const dispose = ctx.skills.register(skill)
        if (typeof dispose === 'function') registered.push(dispose)
      }
    } catch (error) {
      warnOnce(`${name}: 注册中文技能描述失败，回落英文原文：${String((error && error.message) || error)}`)
      clear()
    }
  }

  sync()

  // 用户在设置页切换语言后重新对账；事件名与 dsh-settings 的 emit 一致。
  if (mode === 'auto' && typeof ctx.on === 'function') {
    ctx.on('settings/document-updated', (ns) => {
      if (ns !== 'locale') return
      try { sync() } catch (error) {
        warnOnce(`${name}: 语言切换后对账失败：${String((error && error.message) || error)}`)
      }
    })
  }

  // fiber 销毁时撤掉注册，避免残留 runtime 技能压住别的预设。
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => clear, `${name}: dispose skill overrides`)
  } else if (typeof ctx.on === 'function') {
    ctx.on('dispose', clear)
  }
}
