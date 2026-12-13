/**
 * 共享宿主发现：从「候选路径」找到一份**普通 node 能读**的宿主目录。
 *
 * 为什么需要抽出来：0.3.0 起桌面版把 dsh 打进 `Resources/app.asar`，普通 node
 * 读不进 asar 内部，于是 verify-mount / verify-lines / snapshot-host-surface
 * 各自维护的那份 CANDIDATES 全部落空，关键检查在真实环境下退化成 SKIP。
 * 三个脚本原本还各写一套、互不一致。
 *
 * 这个模块只负责一件事：**宿主在哪里**。判定「这份宿主能不能用」由调用方
 * 通过 `isUsable` 传进来 —— 各脚本的判据本来就不同（mount 看 node_modules
 * 形状，lines/snapshot 看能否 resolve 一个包），不能在这里统一。
 *
 * 发现顺序（与改造前一致，只是补了 asar 解包）：
 *   1. process.env.DSH_ROOT
 *   2. <repoRoot>/node_modules/@deepseek-ai/dsh
 *   3. 桌面 App 的 Resources/app/dsh（两个 App 名变体）
 *   4. 桌面 App 的 Resources/app.asar（两个变体）→ 解包到缓存后使用
 *
 * asar 解包：`npx --yes @electron/asar extract <asar> <dir>`。
 * - 缓存目录按 asar 的 size + mtime 命名，asar 一变缓存名就变，旧缓存自然失效；
 * - 解包成功才写 `.dsh-host-cache.json` 标记，中途失败的不完整目录不会被误用；
 * - 先解到 `<dir>.tmp-<pid>` 再 rename，避免并发跑两个脚本时互相踩；
 * - npx 不存在 / 解包失败 / 超时 → 返回 `{ root: null, reason }`，绝不抛异常，
 *   调用方据此退回原来的 SKIP 行为。
 *
 * 零依赖：只用 node 内置模块 + npx 子进程。
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'

/** asar 文件名，也是候选路径里用来切分「asar 文件 / 内部子路径」的标记。 */
const ASAR_SEGMENT = 'app.asar'
const MARKER = '.dsh-host-cache.json'
/** 244 MB 的 asar 冷解包在慢盘上也可能到分钟级，留足余量。 */
const EXTRACT_TIMEOUT_MS = 300_000

/**
 * 候选路径，按优先级排列（seq 越小越优先）。
 * 含 `app.asar` 段的候选一律按「需要解包」处理，不做 existsSync 判断 ——
 * 形如 `.../app.asar/dsh` 的路径在普通 node 里永远是 false。
 */
export function hostCandidates(repoRoot, env = process.env) {
  return [
    { path: env.DSH_ROOT, source: 'env' },
    { path: join(repoRoot, 'node_modules', '@deepseek-ai', 'dsh'), source: 'repo' },
    { path: '/Applications/DeepSeek Harness.app/Contents/Resources/app/dsh', source: 'app' },
    { path: '/Applications/DeepSeek-Harness.app/Contents/Resources/app/dsh', source: 'app' },
    { path: '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar', source: 'asar' },
    { path: '/Applications/DeepSeek-Harness.app/Contents/Resources/app.asar', source: 'asar' },
  ].filter(entry => typeof entry.path === 'string' && entry.path !== '')
}

/**
 * 把候选路径拆成 asar 文件与内部子路径。
 * `.../app.asar/dsh` → `{ asarPath: '.../app.asar', inner: 'dsh' }`
 * `.../app.asar`     → `{ asarPath: '.../app.asar', inner: '' }`
 * 不含 asar 段 → null。
 */
function splitAsar(candidate) {
  const absolute = resolve(candidate)
  const segments = absolute.split(sep)
  const index = segments.indexOf(ASAR_SEGMENT)
  if (index === -1) return null
  return {
    asarPath: segments.slice(0, index + 1).join(sep),
    inner: segments.slice(index + 1).join(sep),
  }
}

/** 缓存目录看起来是完整的解包产物吗（标记 + 宿主目录都在）。 */
function cacheReady(dir, asarPath, size, mtimeMs) {
  try {
    const marker = JSON.parse(readFileSync(join(dir, MARKER), 'utf8'))
    if (marker.asarPath !== asarPath) return false
    if (marker.size !== size) return false
    if (marker.mtimeMs !== mtimeMs) return false
    return existsSync(join(dir, 'dsh', 'package.json')) || existsSync(join(dir, 'package.json'))
  }
  catch {
    return false
  }
}

/** 缓存目录名：asar 的大小 + mtime（ms）。任何一方变化都会换目录。 */
export function asarCacheDir(asarPath) {
  const stat = statSync(asarPath)
  return {
    dir: join(tmpdir(), `dsh-host-${stat.size}-${Math.floor(stat.mtimeMs)}`),
    size: stat.size,
    mtimeMs: Math.floor(stat.mtimeMs),
  }
}

function tail(text, limit = 400) {
  const value = String(text ?? '').trim()
  return value.length > limit ? `…${value.slice(-limit)}` : value
}

/**
 * 确保 asar 已解包到缓存，返回 `{ ok, dir, cached, error }`。
 * 所有失败都是返回值，不抛。
 */
export function ensureAsarExtracted(asarPath, { log } = {}) {
  let layout
  try {
    layout = asarCacheDir(asarPath)
  }
  catch (error) {
    return { ok: false, error: `读不到 asar 文件：${error instanceof Error ? error.message : String(error)}` }
  }

  const { dir, size, mtimeMs } = layout
  if (cacheReady(dir, asarPath, size, mtimeMs)) {
    log?.(`（宿主）复用 asar 解包缓存：${dir}`)
    return { ok: true, dir, cached: true }
  }

  const npx = process.platform === 'win32' ? 'npx.cmd' : 'npx'
  const staging = `${dir}.tmp-${process.pid}`
  rmSync(staging, { recursive: true, force: true })
  mkdirSync(staging, { recursive: true })

  log?.(`（宿主）asar 需要解包（首次约 10–60 秒）：${asarPath}`)
  const started = Date.now()
  const run = spawnSync(npx, ['--yes', '@electron/asar', 'extract', asarPath, staging], {
    encoding: 'utf8',
    timeout: EXTRACT_TIMEOUT_MS,
    maxBuffer: 64 * 1024 * 1024,
  })
  const elapsed = Date.now() - started

  if (run.error) {
    rmSync(staging, { recursive: true, force: true })
    const reason = run.error.code === 'ENOENT'
      ? 'npx 不可用（PATH 里找不到 npx）'
      : run.error.code === 'ETIMEDOUT'
        ? `解包超时（>${EXTRACT_TIMEOUT_MS / 1000}s）`
        : `npx 调用失败：${run.error.message}`
    return { ok: false, error: reason }
  }
  if (run.status !== 0) {
    rmSync(staging, { recursive: true, force: true })
    return {
      ok: false,
      error: `@electron/asar 解包失败（exit ${run.status}）：${tail(run.stderr) || tail(run.stdout) || '无输出'}`
        + '；离线环境需先缓存该包，或手工解包后设 DSH_ROOT',
    }
  }

  writeFileSync(join(staging, MARKER), `${JSON.stringify({
    asarPath,
    size,
    mtimeMs,
    extractedAt: new Date().toISOString(),
    seconds: Number((elapsed / 1000).toFixed(1)),
  }, null, 2)}\n`)

  try {
    renameSync(staging, dir)
  }
  catch (error) {
    // 并发情形：另一个进程先完成了 rename。以对方的产物为准。
    rmSync(staging, { recursive: true, force: true })
    if (cacheReady(dir, asarPath, size, mtimeMs)) {
      log?.(`（宿主）复用 asar 解包缓存：${dir}`)
      return { ok: true, dir, cached: true }
    }
    return { ok: false, error: `缓存目录写入失败：${error instanceof Error ? error.message : String(error)}` }
  }

  log?.(`（宿主）asar 已解包，用时 ${(elapsed / 1000).toFixed(1)}s：${dir}`)
  return { ok: true, dir, cached: false, seconds: Number((elapsed / 1000).toFixed(1)) }
}

/**
 * 解包根下哪一层是宿主 runtime。
 * 实测 0.3.0-rc.1 的 asar 根是 `dsh` / `lib` / `native` / `node_modules` / `renderer`，
 * 宿主在 `dsh/`；万一将来挪到根，退回根目录。
 */
function pickHostDir(extractedDir, inner) {
  if (inner !== '') return join(extractedDir, inner)
  const nested = join(extractedDir, 'dsh')
  return existsSync(join(nested, 'package.json')) ? nested : extractedDir
}

/**
 * 找到一份可读宿主。
 *
 * @param {object} options
 * @param {string} options.repoRoot  `scripts/` 的上一级
 * @param {(dir: string) => boolean} options.isUsable  各脚本自己的「可用」判据
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {(msg: string) => void} [options.log]  解包/复用日志；传 null 静默
 * @returns {{ root: string|null, source: string|null, asarPath?: string, extractedTo?: string, cached?: boolean, reason?: string }}
 */
export function findHostRoot({ repoRoot, isUsable, env = process.env, log = console.log } = {}) {
  if (typeof isUsable !== 'function') throw new TypeError('findHostRoot 需要 isUsable(dir) 判据')

  const tried = []
  let asarFailure = null
  let asarMissing = []

  for (const entry of hostCandidates(repoRoot, env)) {
    const asar = splitAsar(entry.path)

    if (asar === null) {
      // 普通目录候选：形状与判据都由调用方决定
      if (isUsable(entry.path)) {
        return { root: entry.path, source: entry.source }
      }
      tried.push(entry.path)
      continue
    }

    // asar 候选
    if (!existsSync(asar.asarPath)) {
      asarMissing.push(asar.asarPath)
      continue
    }
    const extracted = ensureAsarExtracted(asar.asarPath, { log })
    if (!extracted.ok) {
      asarFailure = { asarPath: asar.asarPath, error: extracted.error }
      continue
    }
    const root = pickHostDir(extracted.dir, asar.inner)
    if (isUsable(root)) {
      return {
        root,
        source: 'asar',
        asarPath: asar.asarPath,
        extractedTo: extracted.dir,
        cached: extracted.cached === true,
      }
    }
    tried.push(`${asar.asarPath}${asar.inner ? `${sep}${asar.inner}` : ''}（已解包但判据不通过）`)
  }

  return { root: null, source: null, reason: explain({ tried, asarMissing, asarFailure }) }
}

function explain({ tried, asarMissing, asarFailure }) {
  if (asarFailure !== null) {
    return `宿主以 asar 打包，自动解包失败：${asarFailure.error}`
      + `\n   手工解包后指定 DSH_ROOT 再跑：`
      + `\n     npx --yes @electron/asar extract "${asarFailure.asarPath}" /tmp/dsh-asar`
      + `\n     DSH_ROOT=/tmp/dsh-asar/dsh node scripts/<本脚本>`
  }
  if (asarMissing.length > 0) {
    return `没找到可用的 DSH 安装；这些 asar 路径都不存在：${asarMissing.join('、')}`
  }
  return `没找到 DSH 安装，跳过（可用 DSH_ROOT 指定；已尝试：${tried.join('、') || '无候选'}）`
}
