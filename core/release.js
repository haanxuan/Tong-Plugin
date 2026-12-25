import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { createWriteStream } from "node:fs"
import fs from "node:fs/promises"
import path from "node:path"
import { pipeline } from "node:stream/promises"
import { promisify } from "node:util"

const exec = promisify(execFile)
const repo = "Tong068/Tong.Bot"
const versionPattern = /^v?\d+\.\d+\.\d+(?:[-.][\w.-]+)?$/
const windows = process.platform === "win32"
export const executable = windows ? "tong-server.exe" : "tong-server"

export function releaseName(platform = process.platform, arch = process.arch) {
  if (arch !== "x64" || !["linux", "win32"].includes(platform))
    throw new Error(`Tong.Bot 官方暂未提供 ${platform}/${arch} 安装包，请使用外部服务`)
  return platform === "win32" ? "tong-bot-windows-x86_64.zip" : "tong-bot-linux-x86_64.tar.gz"
}

// 普通地址作为完整 URL 的前缀；/{path} 只保留原地址的路径。
function githubUrl(url, proxy) {
  if (!proxy) return url
  if (proxy.endsWith("/{path}")) return proxy.replace(/\/\{path\}$/, new URL(url).pathname)
  return `${proxy.replace(/\/\{url\}$/, "")}/${url}`
}

async function request(url, signal) {
  const response = await fetch(url, { signal, headers: { "User-Agent": "Yunzai-Tong-Plugin" } })
  if (!response.ok) {
    await response.body?.cancel()
    throw new Error(`获取 Tong.Bot 发布包失败：GitHub HTTP ${response.status}`)
  }
  return response
}

async function download(url, asset, file, signal) {
  if (
    !/^sha256:[a-f0-9]{64}$/.test(asset.digest) ||
    !Number.isSafeInteger(asset.size) ||
    asset.size < 1 ||
    asset.size > 128 * 1024 * 1024
  )
    throw new Error("官方发布包缺少有效的 SHA-256 或大小异常")
  const response = await request(url, signal)
  const hash = createHash("sha256")
  let size = 0
  await pipeline(
    response.body,
    async function* (chunks) {
      for await (const chunk of chunks) {
        size += chunk.length
        if (size > asset.size) throw new Error("下载大小超过官方声明")
        hash.update(chunk)
        yield chunk
      }
    },
    createWriteStream(file, { flags: "wx", mode: 0o600 }),
    { signal },
  )
  if (size !== asset.size || `sha256:${hash.digest("hex")}` !== asset.digest)
    throw new Error("Tong.Bot 安装包大小或 SHA-256 校验失败")
}

async function checkApp(dir) {
  for (const name of [
    executable,
    windows ? "tong-media-tool.exe" : "tong-media-tool",
    "web/dist/index.html",
  ]) {
    const file = await fs.lstat(path.join(dir, name))
    if (!file.isFile() || !file.size) throw new Error(`Tong.Bot 缺少有效的 ${name}`)
  }
}

export async function installedVersion(root, folder = "app") {
  const app = path.join(root, folder)
  const stat = await fs.lstat(app).catch(err => {
    if (err.code !== "ENOENT") throw err
  })
  if (!stat) return null
  try {
    if (!stat.isDirectory()) throw new Error()
    const version = (await fs.readFile(path.join(app, ".version"), "utf8")).trim()
    if (!versionPattern.test(version)) throw new Error()
    await checkApp(app)
    return version
  } catch {
    throw new Error(`data/TongBot/${folder} 不是完整的托管安装，请先备份并移走该目录再安装`)
  }
}

async function unpack(stage, name, signal) {
  const tar = windows ? path.join(process.env.SystemRoot, "System32", "tar.exe") : "tar"
  const options = { cwd: stage, windowsHide: true, signal, timeout: 60000 }
  const prefix = name.replace(/\.(?:zip|tar\.gz)$/, "")
  try {
    const { stdout } = await exec(tar, ["-tf", name], options)
    for (const entry of stdout.trimEnd().split(/\r?\n/)) {
      if (!entry.startsWith(`${prefix}/`) || /[\\:]/.test(entry) || entry.split("/").includes(".."))
        throw new Error("安装包目录结构不符合预期")
    }
    await exec(tar, ["--no-same-owner", "-xf", name], options)
  } catch (err) {
    signal.throwIfAborted()
    if (err.code === "ENOENT") throw new Error("缺少系统 tar 解压工具，请安装后重试")
    throw new Error("Tong.Bot 发布包解压失败，请检查系统 tar 和发布包结构", { cause: err })
  }
  const dir = path.join(stage, prefix)
  await checkApp(dir)
  if (!windows) {
    await fs.chmod(path.join(dir, executable), 0o755)
    await fs.chmod(path.join(dir, "tong-media-tool"), 0o755)
  }
  return dir
}

// 官方稳定版按数字段比较，避免将 0.1.9 当作比 0.1.10 更新的版本。
export function newerVersion(version, current) {
  if (!current) return true
  const parts = value => value.replace(/^v/, "").split("-")[0].split(".").map(Number)
  const next = parts(version)
  const old = parts(current)
  for (let i = 0; i < Math.max(next.length, old.length); i++) {
    const diff = (next[i] ?? 0) - (old[i] ?? 0)
    if (diff) return diff > 0
  }
  return current.includes("-") && !version.includes("-")
}

export async function latestRelease(signal, githubApiProxy) {
  const name = releaseName()
  const api = `https://api.github.com/repos/${repo}/releases/latest`
  const response = await request(
    githubUrl(api, githubApiProxy),
    AbortSignal.any([signal, AbortSignal.timeout(30000)]),
  )
  const { tag_name: version, assets, draft, prerelease } = await response.json()
  if (typeof version !== "string" || !versionPattern.test(version) || draft || prerelease)
    throw new Error("官方稳定版本号无效")
  const asset = assets?.find(item => item.name === name)
  if (!asset) throw new Error(`官方 ${version} 未提供 ${name}`)
  return { version, asset }
}

// 先在同一文件系统准备好完整程序，再切换目录。启动失败时恢复旧目录。
async function replaceProgram(root, folder, candidate, current, signal, { stop, start } = {}) {
  const target = path.join(root, folder)
  const stage = await fs.mkdtemp(path.join(root, ".switch-"))
  const backup = path.join(stage, "previous")
  let keepBackup = false
  try {
    signal.throwIfAborted()
    await stop?.()
    if (current) {
      await fs.rename(target, backup)
      keepBackup = true
    }
    let switched = false
    try {
      await fs.rename(candidate, target)
      switched = true
      await start?.()
    } catch (err) {
      if (current) {
        if (switched) await fs.rename(target, path.join(stage, "failed"))
        await fs.rename(backup, target)
        keepBackup = false
      }
      throw err
    }
    keepBackup = false
  } finally {
    if (!keepBackup) await fs.rm(stage, { recursive: true, force: true })
  }
}

export async function activatePending(root, current, signal, options) {
  const version = await installedVersion(root, "pending")
  if (!version || !newerVersion(version, current)) return current
  await replaceProgram(root, "app", path.join(root, "pending"), current, signal, options)
  return version
}

// 延迟更新只写 pending，不动运行中的 app，也不影响 Windows 正在使用的文件。
export async function installRelease(root, current, signal, options = {}) {
  const { githubProxy, githubApiProxy, defer } = options
  const { version, asset } = options.release ?? (await latestRelease(signal, githubApiProxy))
  const pending = await installedVersion(root, "pending")
  if (newerVersion(version, current) && newerVersion(version, pending)) {
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(180000)])
    await fs.mkdir(root, { recursive: true, mode: 0o700 })
    const stage = await fs.mkdtemp(path.join(root, ".install-"))
    try {
      const name = releaseName()
      const url = `https://github.com/${repo}/releases/download/${version}/${name}`
      await download(githubUrl(url, githubProxy), asset, path.join(stage, name), timeout)
      const candidate = await unpack(stage, name, timeout)
      await fs.writeFile(path.join(candidate, ".version"), version, { flag: "wx" })
      await replaceProgram(root, "pending", candidate, pending, signal)
    } finally {
      await fs.rm(stage, { recursive: true, force: true })
    }
  }
  if (defer) return (await installedVersion(root, "pending")) ?? current
  return activatePending(root, current, signal, options)
}
