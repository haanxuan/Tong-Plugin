import { spawn } from "node:child_process"
import { writeFileSync } from "node:fs"
import fs from "node:fs/promises"
import { createServer } from "node:net"
import path from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import {
  activatePending,
  executable,
  installedVersion,
  installRelease,
  latestRelease,
  newerVersion,
} from "./release.js"
import UpdateNotice from "./update-notice.js"

const host = "127.0.0.1"

// 先试绑定，不能将恰好占用同端口的其他服务当成自己的子进程。
async function checkPort(port) {
  await new Promise((resolve, reject) => {
    const server = createServer()
    server.once("error", err =>
      reject(new Error(`本机端口 ${port} 不可用（${err.code}），请检查 baseUrl`)),
    )
    server.listen({ host, port, exclusive: true }, () => server.close(resolve))
  })
}

// Windows 的 child.kill 不触发 Rust 的 Ctrl+C 清理。只在托管进程已退出后，
// 按官方 Store 格式清理它自己的标记；不扫描其他目录，也不删除未知锁。
async function releaseLocks(root, pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return
  const accounts = path.join(root, ".private/tong-client/accounts")
  const owned = async file => {
    const stat = await fs.lstat(file).catch(err => {
      if (err.code !== "ENOENT") throw err
    })
    if (!stat?.isFile() || stat.size > 256) return false
    const lock = await fs
      .readFile(file, "utf8")
      .then(JSON.parse)
      .catch(() => null)
    return lock?.pid === pid && /^[a-f0-9-]{36}$/i.test(lock.owner)
  }
  const main = path.join(accounts, "owner.lock")
  if (!(await owned(main))) return
  for (const item of await fs.readdir(accounts, { withFileTypes: true })) {
    if (!item.isDirectory() || !/^[a-f0-9-]{36}$/i.test(item.name)) continue
    const file = path.join(accounts, item.name, "owner.lock")
    if (await owned(file)) await fs.unlink(file)
  }
  await fs.unlink(main)
}

export default class TongService {
  child = null
  ready = false
  pending = null

  constructor(bot, root = path.resolve("data/TongBot"), spawnProcess = spawn) {
    this.spawnProcess = spawnProcess
    this.bot = bot
    this.notice = new UpdateNotice(bot)
    this.root = root
    this.interrupted = path.join(root, ".interrupted")
  }

  log(level, message) {
    this.bot.makeLog(level, `本机 Tong.Bot：${message}`, "Tong")
  }

  async status(config) {
    const version = await installedVersion(this.root)
    const pending = await installedVersion(this.root, "pending")
    const state = this.pending
      ? "操作中"
      : this.ready
        ? `运行中（PID ${this.child.pid}）`
        : "未运行"
    return [
      `本机 Tong.Bot ${version ?? "未安装"} · ${state}`,
      pending ? `待生效版本：${pending}（下次启动或 #Tong重启 时切换）` : "",
      `随 Yunzai 启动：${config.localService ? "开启" : "关闭"}`,
      this.ready ? `管理台：${config.baseUrl}/admin/` : "",
    ]
      .filter(Boolean)
      .join("\n")
  }

  async run(action, config) {
    if (action === "服务状态") return this.status(config)
    if (this.pending) throw new Error("本机服务正在操作中，请稍后再试")
    if (!config.localService) throw new Error("未开启本机托管，请先发送 #Tong安装")
    if (!["安装", "启动", "停止", "重启", "更新", "自动检查"].includes(action))
      throw new Error("未知的服务指令")
    this.controller = new AbortController()
    this.pending = this.execute(action, config, this.controller.signal).finally(() => {
      this.pending = null
      this.controller = null
    })
    return this.pending
  }

  async execute(action, config, signal) {
    if (action === "停止") {
      await this.stop()
      return "本机 Tong.Bot 已停止，下一次启动 Yunzai 时将恢复"
    }
    const { baseUrl, githubProxy, githubApiProxy } = config
    let version = await installedVersion(this.root)
    signal.throwIfAborted()
    let release
    const automatic = action === "自动检查"
    if (automatic) {
      const { mode } = config.autoUpdate
      if (!version || mode === "off") return
      release = await latestRelease(signal, githubApiProxy)
      const pending = await installedVersion(this.root, "pending")
      signal.throwIfAborted()
      if (!newerVersion(release.version, version)) return
      if (pending && !newerVersion(release.version, pending) && mode !== "restart") return
      // 通知独立排队，多个目标之间的等待不占用服务操作锁。
      void this.notice.announce(version, release.version, config.autoUpdate)
      if (mode === "notify") return
    }
    if (action === "更新" || automatic) {
      if (!version) throw new Error("请先发送 #Tong安装")
      const running = this.ready
      try {
        const latest = await installRelease(this.root, version, signal, {
          release,
          defer: automatic && config.autoUpdate.mode === "update",
          githubProxy,
          githubApiProxy,
          stop: running ? () => this.stop() : undefined,
          start: running ? () => this.launch(baseUrl, signal) : undefined,
        })
        if (automatic && config.autoUpdate.mode === "update")
          return `Tong.Bot ${latest} 已准备好，下次启动生效`
        return latest === version
          ? `已是最新版本 ${latest}`
          : `Tong.Bot 已更新：${version} → ${latest}`
      } catch (err) {
        if (
          running &&
          !this.child &&
          !signal.aborted &&
          (await installedVersion(this.root)) === version
        )
          await this.launch(baseUrl, signal)
        throw err
      }
    }
    if (action === "重启") await this.stop()
    if (!version) {
      await checkPort(Number(new URL(baseUrl).port || 80))
      this.log("info", "正在从 GitHub 下载并校验官方发布包")
      version = await installRelease(this.root, null, signal, { githubProxy, githubApiProxy })
    } else if (!this.ready) {
      try {
        version = await activatePending(this.root, version, signal, {
          start: () => this.launch(baseUrl, signal),
        })
      } catch (err) {
        signal.throwIfAborted()
        if ((await installedVersion(this.root)) !== version) throw err
        this.log("warn", `待更新版本切换失败，继续启动 ${version}：${err.message}`)
      }
    }
    if (!this.ready) await this.launch(baseUrl, signal)
    return `本机 Tong.Bot ${version} 已启动\n管理台：${baseUrl}/admin/`
  }

  async launch(baseUrl, signal) {
    await this.exited
    const pid = await fs.readFile(this.interrupted, "utf8").catch(err => {
      if (err.code !== "ENOENT") throw err
    })
    if (pid && /^[1-9]\d{0,9}$/.test(pid)) {
      try {
        process.kill(Number(pid), 0)
        throw new Error("上次托管进程尚未退出")
      } catch (err) {
        if (err.code !== "ESRCH") throw err
      }
      await releaseLocks(this.root, Number(pid))
      await fs.unlink(this.interrupted)
    }
    const port = new URL(baseUrl).port || "80"
    await checkPort(Number(port))
    signal.throwIfAborted()
    const cwd = path.join(this.root, "app")
    const child = this.spawnProcess(
      path.join(cwd, executable),
      [
        "--host",
        host,
        "--port",
        port,
        "--data-dir",
        this.root,
        "--ui-dir",
        path.join(cwd, "web", "dist"),
      ],
      { cwd, windowsHide: true, stdio: ["ignore", "inherit", "inherit"] },
    )
    this.child = child
    // 直接 process.exit() 不等待异步清理，保留同步兜底。
    const onExit = () => {
      try {
        if (child.kill("SIGKILL"))
          writeFileSync(this.interrupted, String(child.pid), { mode: 0o600, flag: "wx" })
      } catch {}
    }
    process.once("exit", onExit)
    let failure
    child.on("error", err => {
      failure = err
    })
    this.exited = new Promise(resolve => {
      child.once("close", (code, reason) => {
        process.off("exit", onExit)
        const unexpected = this.ready
        this.ready = false
        this.child = null
        failure ??= new Error(`进程退出（${reason || code}）`)
        if (unexpected) this.log("error", `${failure.message}，可发送 #Tong启动 恢复`)
        resolve(
          releaseLocks(this.root, child.pid).catch(err =>
            this.log("warn", `清理进程锁失败：${err.message}`),
          ),
        )
      })
    })
    try {
      const deadline = Date.now() + 20000
      while (Date.now() < deadline) {
        signal.throwIfAborted()
        if (failure) throw failure
        const response = await fetch(`${baseUrl}/healthz`, {
          redirect: "error",
          signal: AbortSignal.any([signal, AbortSignal.timeout(1000)]),
        }).catch(() => null)
        await response?.body?.cancel()
        if (response?.ok && this.child === child && !failure) {
          signal.throwIfAborted()
          this.ready = true
          this.log("info", `已启动（PID ${child.pid}），管理台 ${baseUrl}/admin/`)
          return
        }
        await delay(200, undefined, { signal })
      }
      throw new Error("等待 /healthz 超时，请检查 Tong.Bot 运行日志")
    } catch (err) {
      await this.stop()
      throw err
    }
  }

  async stop() {
    const child = this.child
    if (!child) return this.exited
    this.ready = false
    child.kill("SIGTERM")
    const timer = setTimeout(() => child.kill("SIGKILL"), 5000)
    try {
      await this.exited
    } finally {
      clearTimeout(timer)
    }
  }

  async close() {
    this.controller?.abort()
    const sending = this.notice.cancel()
    await this.pending?.catch(() => {})
    await this.stop()
    await sending
  }
}
