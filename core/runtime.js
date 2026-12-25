import { isDeepStrictEqual } from "node:util"
import TongAdapter from "../adapter/index.js"
import { enableLocalService, validateConfig, watchConfig } from "./config.js"
import { ctx } from "./context.js"
import { connectionSettings } from "./onebot.js"
import TongService from "./service.js"
import TongWebLoginServer from "./web-login.js"

export default class TongRuntime {
  closed = true
  tasks = new Set()
  queue = Promise.resolve()
  webLogin = null
  webLoginQueue = Promise.resolve()
  revision = 0

  constructor(config, host, server) {
    this.host = host
    this.server = server
    this.service = new TongService(host)
    this.adapter = this.createAdapter(config)
  }

  createAdapter(config) {
    return new TongAdapter(config, this.host, this.server, {
      service: this.service,
      onLoad: adapter => {
        if (!this.closed && this.adapter === adapter) void this.syncWebLogin(adapter.config)
      },
    })
  }

  startLocal(config) {
    if (!config.enabled || !config.localService || this.service.ready) return
    // 下载和健康检查在后台执行，不能阻塞云崽加载其他适配器。
    void this.service.run("启动", config).catch(err => {
      if (err.name !== "AbortError") this.service.log("error", `启动失败：${err.message}`)
    })
  }

  scheduleUpdates(config) {
    clearTimeout(this.updateTimer)
    this.updateTimer = null
    if (!config.enabled || !config.localService || config.autoUpdate.mode === "off") return
    const check = () => {
      if (this.closed || config !== this.adapter.config) return
      this.updateTimer = setTimeout(check, config.autoUpdate.intervalMinutes * 60000).unref()
      if (this.service.pending || this.tasks.size) return
      void this.run(async adapter => {
        if (adapter.config !== config || this.service.pending) return
        const result = await this.service.run("自动检查", config)
        if (result) this.service.log("info", result)
      }).catch(err => {
        if (err.name !== "AbortError") this.service.log("warn", `自动更新检查失败：${err.message}`)
      })
    }
    // 给云崽和消息通道留出启动时间，不影响第一次启动加载。
    this.updateTimer = setTimeout(check, 60000).unref()
  }

  async manageService(action, version) {
    let enabled
    const result = await this.run(async ({ config }) => {
      if (!config.enabled && action !== "服务状态") throw new Error("请先启用 Tong 适配器")
      const first = action === "安装" && !config.localService
      const target = first ? validateConfig({ ...config, localService: true }) : config
      const message = await this.service.run(action, target, version)
      if (!first) return message
      try {
        enabled = await enableLocalService(config)
      } catch (err) {
        await this.service.close()
        throw err
      }
      return `${message}\n已开启随 Yunzai 启动。首次使用请创建管理员并配置 Tong.sign。`
    })
    // update 会等待所有命令结束，必须在 run 之外应用新配置。
    if (enabled) await this.update(enabled)
    return result
  }

  syncWebLogin(config) {
    const task = this.webLoginQueue
      .catch(() => {})
      .then(async () => {
        const shouldRun =
          !this.closed &&
          Boolean(config?.enabled) &&
          Boolean(config?.webLogin?.enabled) &&
          Boolean(this.adapter?.active) &&
          this.adapter?.config === config
        if (!shouldRun) {
          if (this.webLogin) {
            const current = this.webLogin
            this.webLogin = null
            await current.stop()
          }
          return
        }
        if (this.webLogin && isDeepStrictEqual(this.webLogin.settings, config.webLogin)) return
        if (this.webLogin) {
          const previous = this.webLogin
          this.webLogin = null
          await previous.stop()
        }
        if (this.closed || this.adapter?.config !== config || !this.adapter?.active) return
        const server = new TongWebLoginServer(this, config.webLogin)
        try {
          await server.start()
        } catch (err) {
          this.host.makeLog(
            "error",
            `网页登录服务启动失败（${config.webLogin.host}:${config.webLogin.port}）：${err.message}`,
            "Tong",
          )
          return
        }
        if (this.closed || this.adapter?.config !== config || !this.adapter?.active) {
          await server.stop()
          return
        }
        this.webLogin = server
      })
    this.webLoginQueue = task
    return task
  }

  start(load = false) {
    if (!this.closed) return
    this.closed = false
    ctx.runtime = this
    ctx.adapter = this.adapter
    ctx.config = this.adapter.config
    this.host.adapter.push(this.adapter)
    this.stopWatching = watchConfig(
      config => this.update(config),
      err => this.host.makeLog("warn", `配置未应用，继续使用原配置：${err.message}`, "Tong"),
      { initialConfig: this.adapter.config },
    )
    this.exitHandler = () => this.close()
    this.host.on("exit", this.exitHandler)
    this.startLocal(this.adapter.config)
    this.scheduleUpdates(this.adapter.config)
    if (load) this.adapter.load()
  }

  async run(action, { continuation = false } = {}) {
    // 同会话的继续登录、验证和取消必须能推进正在等待的任务。
    const continuing =
      continuation === true ? this.adapter.pending.size : this.adapter.pending.has(continuation)
    if (!continuing) {
      let queue
      do {
        queue = this.queue
        await queue.catch(() => {})
      } while (queue !== this.queue)
    }
    if (this.closed) throw new DOMException("Tong 插件已卸载", "AbortError")
    const adapter = this.adapter
    const task = Promise.resolve().then(() => {
      if (this.closed) throw new DOMException("Tong 插件已卸载", "AbortError")
      return action(adapter)
    })
    this.tasks.add(task)
    try {
      return await task
    } finally {
      this.tasks.delete(task)
    }
  }

  update(input) {
    const config = validateConfig(input)
    if (config.enabled) connectionSettings(config, this.server)
    const revision = ++this.revision
    const task = this.queue
      .catch(() => {})
      .then(async () => {
        if (this.closed || revision !== this.revision) return false
        if (isDeepStrictEqual(config, this.adapter.config)) return false
        if (this.tasks.size) this.host.makeLog("info", "配置已更新，等待当前操作完成后应用", "Tong")
        while (this.tasks.size) await Promise.allSettled([...this.tasks])
        if (this.closed || revision !== this.revision) return false
        const previous = this.adapter
        const adapter = this.createAdapter(config)
        // 保留群消息回执，以及同一管理服务的连接指纹，避免重复登录或无谓重连。
        adapter.loginMessages = new Map(previous.loginMessages)
        await previous.close()
        const wasLocal = previous.config.enabled && previous.config.localService
        const sameLocal = wasLocal && config.enabled && config.localService && previous.config.baseUrl === config.baseUrl
        if (wasLocal && !sameLocal) await this.service.close()
        if (this.closed) return false
        if (previous.config.baseUrl === config.baseUrl)
          adapter.connectionCache = new Map(previous.connectionCache)
        this.adapter = adapter
        ctx.adapter = adapter
        ctx.config = config
        if (config.autoUpdate.mode === "off" || !isDeepStrictEqual(previous.config.autoUpdate.targets, config.autoUpdate.targets))
          this.service.notice.cancel()
        this.host.adapter.push(adapter)
        if (!sameLocal) this.startLocal(config)
        this.scheduleUpdates(config)
        adapter.load()
        await this.syncWebLogin(config)
        this.host.makeLog("info", "配置已自动生效", "Tong")
        return true
      })
    this.queue = task
    return task
  }

  close() {
    if (this.closed) return this.closing
    this.closed = true
    this.stopWatching?.()
    clearTimeout(this.updateTimer)
    this.updateTimer = null
    this.host.off("exit", this.exitHandler)
    this.closing = (async () => {
      await Promise.all([this.adapter.close(), this.service.close()])
      await this.syncWebLogin(null)
      await this.queue.catch(() => {})
      await Promise.allSettled([...this.tasks])
      await this.webLoginQueue.catch(() => {})
      if (ctx.runtime === this) {
        ctx.runtime = null
        ctx.adapter = null
      }
    })()
    return this.closing
  }
}
