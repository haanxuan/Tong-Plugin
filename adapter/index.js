import { createHash } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"
import TongApi from "../core/api.js"
import { resolveProtocol } from "../core/config.js"
import {
  connectionSettings,
  connectionFingerprint,
  sameConnection,
  connectionStatus,
} from "../core/onebot.js"

export function loginInstanceName(requesterId, date = new Date()) {
  const qq = /^[1-9][0-9]{4,11}$/.test(String(requesterId)) ? String(requesterId) : "Yunzai"
  const time = `${date.getFullYear()}/${date.getMonth() + 1}/${date.getDate()} ${date.getHours()}:${String(date.getMinutes()).padStart(2, "0")}`
  return `${qq} - ${time}`
}

// 只管理账号登录和 OneBot 配置；消息及 Bot[QQ] 完全由 Yunzai OneBotv11 适配器负责。
export default class TongAdapter {
  id = "Tong"
  name = "Tong"
  path = "Tong-Plugin"
  version = "2.0.0"
  active = false
  pending = new Map()
  loginMessages = new Map()
  instanceLocks = new Set()
  connectionTasks = new Map()
  connectionCache = new Map()
  syncErrors = new Map()

  constructor(config, host = globalThis.Bot, server = {}) {
    this.config = config
    this.host = host
    this.server = server
  }
  log(level, message) {
    this.host.makeLog(level, message, "Tong")
  }
  selected(instance) {
    return !this.config.instanceIds.length || this.config.instanceIds.includes(instance.id)
  }

  load() {
    if (this.active || this.closing || !this.config.enabled) return
    this.settings = connectionSettings(this.config, this.server)
    this.api = new TongApi(this.config)
    this.controller = new AbortController()
    this.active = true
    this.exitHandler = () => this.close()
    this.host.on("exit", this.exitHandler)
    this.log("info", `消息通道：Tong.Bot 全局 OneBot 反向 WebSocket；目标 ${this.settings.url}`)
    this.syncTask = this.runSync()
  }

  async runSync() {
    const signal = this.controller.signal
    let failures = 0
    while (!signal.aborted) {
      let wait = this.config.syncIntervalMs
      try {
        await this.syncAccounts()
        failures = 0
        this.syncErrors.delete("service")
      } catch (err) {
        if (signal.aborted) break
        if (this.syncErrors.get("service") !== err.message)
          this.log("warn", `OneBot 配置同步失败：${err.message}`)
        this.syncErrors.set("service", err.message)
        const maximum = Math.max(this.config.syncIntervalMs, this.config.reconnectIntervalMs)
        wait = Math.min(this.config.reconnectIntervalMs * 2 ** Math.min(failures++, 20), maximum)
      }
      await delay(wait, undefined, { signal }).catch(() => {})
    }
  }

  syncAccounts() {
    if (this.syncPromise) return this.syncPromise
    this.syncPromise = (async () => {
      const rows = await this.api.instances({ signal: this.controller.signal })
      const hasAccounts = rows.some(
        row => this.active && this.selected(row) && row.uin && !row.transferSuspended,
      )
      if (hasAccounts) {
        try {
          await this.ensureConnection()
          this.syncErrors.delete("global")
        } catch (err) {
          if (!this.active) return rows
          if (this.syncErrors.get("global") !== err.message)
            this.log("warn", `全局 OneBot 配置同步失败：${err.message}`)
          this.syncErrors.set("global", err.message)
        }
      }
      return rows
    })().finally(() => {
      this.syncPromise = null
    })
    return this.syncPromise
  }

  ensureConnection(row) {
    if (row && !this.selected(row)) return Promise.reject(new Error("此实例不在 instanceIds 中"))
    if (row && !row.uin) return Promise.reject(new Error("QQ 尚未绑定，请先扫码登录"))
    const existingBot = row?.uin && this.host[row.uin]
    if (existingBot && existingBot.adapter?.name !== "OneBotv11")
      return Promise.reject(
        new Error(
          `QQ ${row.uin} 已由 ${existingBot.adapter?.name || "其他适配器"} 接入，请先停止原适配器中的该账号`,
        ),
      )
    const key = "global"
    if (this.connectionTasks.has(key)) return this.connectionTasks.get(key)
    const task = this.configureConnection().finally(() => this.connectionTasks.delete(key))
    this.connectionTasks.set(key, task)
    return task
  }

  async configureConnection() {
    const signal = this.controller.signal
    const body = { ...this.settings, instanceId: "*" }
    const matchesName = item => item.name.toLowerCase() === body.name.toLowerCase()
    const apply = async () => {
      const connections = await this.api.connections({ signal })
      const cached = this.connectionCache.get("global")
      const own = connections.find(
        item =>
          item.instanceId === "*" &&
          (matchesName(item) || (cached && item.id === cached.id && item.name === cached.name)),
      )
      const legacy = connections.filter(item => item.instanceId !== "*" && matchesName(item))
      const legacyKindConflict = !own && legacy.some(item => item.kind !== "reverse_ws")
      if ((own && own.kind !== "reverse_ws") || legacyKindConflict)
        throw new Error(`连接名 ${body.name} 已被其他连接类型使用，请更换 oneBot.name`)
      const legacyReverse = legacy.filter(item => item.kind === "reverse_ws")
      const target = own ?? legacyReverse[0]
      if (
        !target &&
        connections.some(item => item.instanceId === "*" && item.kind === "reverse_ws")
      )
        throw new Error(
          "Tong.Bot 已有其他全局反向 WS 连接；请在管理台确认后修改 oneBot.name 复用，或移除旧连接",
        )
      const unchanged = target?.instanceId === "*" && sameConnection(target, body, cached)
      const result = unchanged
        ? target
        : target
          ? await this.api.updateConnection(
              target.id,
              { ...body, revision: target.revision },
              signal,
            )
          : await this.api.createConnection(body, signal)
      this.connectionCache.set("global", {
        id: result.id,
        name: result.name,
        revision: result.revision,
        fingerprint: connectionFingerprint(body),
      })
      if (!unchanged) {
        const action = target ? (target.instanceId === "*" ? "更新" : "迁移") : "创建"
        this.log("info", `Tong.Bot 全局 OneBot 反向 WS 配置已${action}`)
      }
      // 旧版插件为每个 QQ 创建同名连接；迁移到 * 后删除重复项，避免全局与账号级连接并行收消息。
      for (const item of legacyReverse)
        if (item.id !== result.id) await this.api.deleteConnection(item.id, item.revision, signal)
      return result
    }
    try {
      return await apply()
    } catch (err) {
      // 只在确定未提交的版本/名称冲突后重新读取，业务超时不重复写入。
      if (
        err.status === 409 &&
        ["ONEBOT_REVISION_CONFLICT", "ONEBOT_NAME_CONFLICT", "ONEBOT_KIND_CONFLICT"].includes(
          err.code,
        )
      )
        return apply()
      throw err
    }
  }

  async waitForOneBot(row, connection) {
    const timeout = AbortSignal.timeout(this.config.oneBot.connectTimeoutSeconds * 1000)
    const signal = AbortSignal.any([this.controller.signal, timeout])
    const deadline = Date.now() + this.config.oneBot.connectTimeoutSeconds * 1000
    let status = connectionStatus(connection, row.id)
    try {
      while (Date.now() < deadline) {
        signal.throwIfAborted()
        const bot = this.host[row.uin]
        if (
          (status?.connected === true || status?.state === "connected") &&
          bot?.adapter?.name === "OneBotv11" &&
          bot.ws?.readyState === 1 &&
          String(bot.info?.user_id) === String(row.uin)
        )
          return connection
        if (status?.state === "error")
          throw new Error(
            `QQ 已登录，但 OneBot 连接失败：${status.error || "请检查目标地址与令牌"}`,
          )
        await delay(
          Math.min(this.config.pollIntervalMs, Math.max(0, deadline - Date.now())),
          undefined,
          { signal },
        )
        if (Date.now() >= deadline) break
        connection = (await this.api.connections({ signal })).find(
          item => item.id === connection.id,
        )
        if (!connection) throw new Error("QQ 已登录，但 OneBot 连接配置已被删除")
        status = connectionStatus(connection, row.id)
      }
    } catch (err) {
      if (!timeout.aborted || this.controller.signal.aborted) throw err
    }
    throw new Error(
      "QQ 已登录，OneBot 配置已保存，但尚未确认 Yunzai 接入；请检查云崽是否已重启、OneBotv11 入口及连接地址，可用 #Tong状态 查看",
    )
  }

  login({ target = "", protocol, key, requesterId, messageKey, messageTtl = 300000 }, send) {
    this.load()
    if (!this.active) return Promise.reject(new Error("Tong 插件已禁用，请在配置中启用"))
    const now = Date.now()
    for (const [id, expires] of this.loginMessages)
      if (expires <= now) this.loginMessages.delete(id)
    if (messageKey) {
      // 在第一个异步操作前占用消息，其他 Bot 的副本不回复、不复用回调。
      if (this.loginMessages.has(messageKey)) return Promise.resolve()
      if (this.loginMessages.size >= 1024)
        this.loginMessages.delete(this.loginMessages.keys().next().value)
      this.loginMessages.set(messageKey, now + messageTtl)
    }
    if (this.pending.has(key))
      return Promise.reject(new Error("当前会话已有登录任务，请先完成扫码或等待任务结束"))
    const promise = this.loginFlow(
      { target, protocol, key, requesterId, requestedAt: new Date() },
      send,
    ).finally(() => this.pending.delete(key))
    this.pending.set(key, promise)
    return promise
  }

  async loginFlow({ target, protocol, requesterId, requestedAt }, send) {
    let signal = this.controller.signal
    let timeout
    const rows = await this.api.instances({ signal })
    let row = target ? rows.find(row => row.id === target || String(row.uin) === target) : undefined
    if (target && !row) throw new Error("未找到对应账号，请查看 #Tong账号")
    const profile = protocol
      ? resolveProtocol(protocol)
      : (row?.profile ?? resolveProtocol(this.config.defaultProtocol))
    if (row && row.profile !== profile)
      throw new Error("已有实例不能跨协议复用；请用 #QQ登录 协议 新建实例")
    if (!row) {
      if (this.config.instanceIds.length)
        throw new Error("已配置实例白名单，请先在管理台创建实例并加入 instanceIds")
      row = await this.api.create(loginInstanceName(requesterId, requestedAt), profile, signal)
    }
    if (!this.selected(row)) throw new Error("此实例不在 instanceIds 中")
    if (row.transferSuspended) throw new Error("实例已迁移并挂起，请先在管理台处理恢复")
    if (row.uin && this.host[row.uin] && this.host[row.uin].adapter?.name !== "OneBotv11")
      throw new Error(`QQ ${row.uin} 已由其他适配器接入，请先断开原账号`)
    const instanceId = row.id
    if (this.instanceLocks.has(instanceId))
      throw new Error("此实例正在登录，请等待当前扫码任务结束")
    this.instanceLocks.add(instanceId)
    const previouslyLoggedIn = Boolean(row.online || row.hasTickets)
    let qqLoggedIn = Boolean(row.online)
    try {
      if (!row.online && !row.connected) await this.api.command(instanceId, "start", signal)
      const deadline = Date.now() + this.config.loginTimeoutSeconds * 1000
      timeout = AbortSignal.timeout(this.config.loginTimeoutSeconds * 1000)
      signal = AbortSignal.any([this.controller.signal, timeout])
      let qrHash = ""
      while (Date.now() < deadline) {
        signal.throwIfAborted()
        row = (await this.api.instances({ signal })).find(item => item.id === instanceId)
        if (!row) throw new Error("登录实例已被删除")
        if (row.online) {
          qqLoggedIn = true
          signal = this.controller.signal
          const connection = await this.ensureConnection(row)
          await this.waitForOneBot(row, connection)
          const message = await this.loginSuccessMessage()
          signal.throwIfAborted()
          await send(message)
          return row
        }
        if (row.error) throw new Error(String(row.error))
        const qr = await this.api.qr(instanceId, signal)
        if (qr) {
          const hash = createHash("sha256").update(qr).digest("hex")
          if (hash !== qrHash) {
            await send(["请使用 QQ摄像头 扫码登录", { type: "image", file: qr }])
            qrHash = hash
          }
        }
        await delay(
          Math.min(this.config.pollIntervalMs, Math.max(0, deadline - Date.now())),
          undefined,
          { signal },
        )
      }
      throw new Error("扫码等待超时")
    } catch (error) {
      const err =
        timeout?.aborted && !qqLoggedIn && !this.controller.signal.aborted
          ? new Error("扫码等待超时")
          : error instanceof Error
            ? error
            : new Error(String(error))
      if (!previouslyLoggedIn && !qqLoggedIn) {
        try {
          qqLoggedIn = await this.cleanupFailedInstance(instanceId)
        } catch (cleanupError) {
          this.log("error", `失败登录实例 ${instanceId} 清理失败：${cleanupError.message}`)
          err.message += "；失败实例未能删除，请检查 Tong.Bot 管理服务"
        }
      }
      err.qqLoggedIn = qqLoggedIn
      throw err
    } finally {
      this.instanceLocks.delete(instanceId)
    }
  }

  async loginSuccessMessage() {
    try {
      const signal = AbortSignal.any([this.controller.signal, AbortSignal.timeout(5000)])
      const rows = await this.api.instances({ signal })
      const accounts = new Set(
        rows
          .filter(row => this.selected(row) && row.uin && (row.online || row.hasTickets))
          .map(row => String(row.uin)),
      )
      if (accounts.size) return `登录成功，共 ${accounts.size} 个账号`
    } catch {}
    return "登录成功"
  }

  async cleanupFailedInstance(instanceId) {
    // 清理独立于登录取消信号，卸载时也能删除未成功的扫码实例。
    const signal = AbortSignal.timeout(5000)
    const current = (await this.api.instances({ signal })).find(row => row.id === instanceId)
    if (!current) return false
    if (current.online || current.hasTickets) return true
    try {
      await this.api.deleteInstance(instanceId, signal)
    } catch (err) {
      if (err.status !== 404) throw err
    }
    return false
  }

  close() {
    const index = this.host.adapter.indexOf(this)
    if (index >= 0) this.host.adapter.splice(index, 1)
    if (this.closing) return this.closing
    if (!this.active) return Promise.resolve()
    this.active = false
    this.controller.abort()
    this.host.off("exit", this.exitHandler)
    this.closing = (async () => {
      try {
        await Promise.allSettled([
          this.syncTask,
          this.syncPromise,
          ...this.pending.values(),
          ...this.connectionTasks.values(),
        ])
      } finally {
        this.api.close()
        this.loginMessages.clear()
        this.instanceLocks.clear()
        this.connectionTasks.clear()
        this.syncErrors.clear()
      }
      // 持久化 OneBot 连接与 QQ 票据由 Tong.Bot 管理，卸载不停止消息通道。
    })().finally(() => {
      this.closing = null
    })
    return this.closing
  }
}
