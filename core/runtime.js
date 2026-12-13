import { isDeepStrictEqual } from "node:util"
import TongAdapter from "../adapter/index.js"
import { validateConfig, watchConfig } from "./config.js"
import { ctx } from "./context.js"
import { connectionSettings } from "./onebot.js"

export default class TongRuntime {
  closed = true
  tasks = new Set()
  queue = Promise.resolve()
  revision = 0

  constructor(config, host, server) {
    this.host = host
    this.server = server
    this.adapter = new TongAdapter(config, host, server)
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
    )
    this.exitHandler = () => this.close()
    this.host.on("exit", this.exitHandler)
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
        const adapter = new TongAdapter(config, this.host, this.server)
        // 保留群消息回执，以及同一管理服务的连接指纹，避免重复登录或无谓重连。
        adapter.loginMessages = new Map(previous.loginMessages)
        await previous.close()
        if (this.closed) return false
        if (previous.config.baseUrl === config.baseUrl)
          adapter.connectionCache = new Map(previous.connectionCache)
        this.adapter = adapter
        ctx.adapter = adapter
        ctx.config = config
        this.host.adapter.push(adapter)
        adapter.load()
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
    this.host.off("exit", this.exitHandler)
    this.closing = (async () => {
      await this.adapter.close()
      await this.queue.catch(() => {})
      await Promise.allSettled([...this.tasks])
      if (ctx.runtime === this) {
        ctx.runtime = null
        ctx.adapter = null
      }
    })()
    return this.closing
  }
}
