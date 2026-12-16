import { createHash } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"
import TongApi from "../core/api.js"
import { resolveProtocol } from "../core/config.js"
import {
  verificationAnswer,
  verificationMessage,
  captchaTicketUrl,
  captchaTicket,
  captchaAutoMessage,
} from "../core/verification.js"
import {
  ONEBOT_ADAPTER,
  isOneBotBot,
  otherBotAlive,
  adapterName,
  clearBotSlot,
} from "../core/bot-slot.js"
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
  version = "2.2.0"
  active = false
  pending = new Map()
  loginTasks = new Map()
  loginResumes = new Map()
  loginMessages = new Map()
  instanceLocks = new Set()
  verifications = new Map()
  connectionTasks = new Map()
  botRefs = new Map()
  restoreCooldown = new Map()

  connectionCache = new Map()
  syncErrors = new Map()

  constructor(config, host = globalThis.Bot, server = {}, { onLoad } = {}) {
    this.config = config
    this.host = host
    this.server = server
    this.onLoad = onLoad
    // 自动 Ticket 查询使用全局 fetch；实例属性便于测试替换。
    this.fetch = globalThis.fetch
  }
  // 记录 OneBotv11 连接对象：核心删除共享槽位后，仍可用它恢复注册。
  rememberBot(uin, bot) {
    if (!uin || !isOneBotBot(bot)) return
    const ws = bot.ws
    if (ws?.readyState === 1) this.botRefs.set(String(uin), ws)
  }

  captureBots() {
    for (const uin of Array.isArray(this.host.uin) ? this.host.uin : [])
      this.rememberBot(uin, this.host[uin])
  }

  // 其他适配器退出后可能残留 Bot 槽位；登录中或状态不明时不抢占。
  ensureSlotFree(uin) {
    const bot = this.host[uin]
    if (!bot || isOneBotBot(bot)) return
    if (otherBotAlive(bot, uin) !== false)
      throw new Error(`QQ ${uin} 已由 ${adapterName(bot) || "其他适配器"} 接入，请先断开原账号`)
    clearBotSlot(this.host, uin)
    this.log("warn", `QQ ${uin} 的旧适配器已离线，已释放残留占用`)
  }

  async guardBots(rows) {
    if (!this.active || !Array.isArray(rows)) return
    for (const row of rows) {
      if (!row?.online || !row.uin || row.transferSuspended || !this.selected(row)) continue
      const uin = String(row.uin)
      const bot = this.host[row.uin]
      if (isOneBotBot(bot)) {
        this.rememberBot(uin, bot)
        const registered =
          bot.ws?.readyState === 1 &&
          String(bot.info?.user_id) === uin &&
          this.host.uin?.some?.(id => String(id) === uin)
        if (registered) continue
      } else if (bot && otherBotAlive(bot, row.uin) !== false) {
        // 对方在线、正在登录或无法判断时不释放槽位。
        continue
      }
      if (bot) {
        clearBotSlot(this.host, row.uin)
        if (isOneBotBot(bot))
          this.log("warn", `QQ ${uin} 的 OneBotv11 注册信息不完整，正在尝试恢复`)
        else this.log("warn", `QQ ${uin} 的旧适配器已离线，已释放残留占用`)
      }
      const ws = this.botRefs.get(uin)
      if (ws?.readyState !== 1) {
        this.botRefs.delete(uin)
        continue
      }
      await this.restoreBot(uin, ws)
    }
  }

  // 复用仍然存活的 WebSocket，重新走 OneBotv11 的注册流程，恢复消息收发。
  async restoreBot(uin, ws) {
    const last = this.restoreCooldown.get(uin) || 0
    if (Date.now() - last < 60000) return
    const adapter = (this.host.adapter || []).find(
      item => item?.name === ONEBOT_ADAPTER && typeof item.connect === "function",
    )
    if (!adapter) return
    this.restoreCooldown.set(uin, Date.now())
    try {
      await adapter.connect({ self_id: Number(uin), time: Date.now() / 1000 }, ws)
      const bot = this.host[uin]
      if (
        !isOneBotBot(bot) ||
        bot.ws !== ws ||
        String(bot.info?.user_id) !== String(uin) ||
        !this.host.uin?.some?.(id => String(id) === String(uin))
      )
        throw new Error("OneBotv11 未完成账号注册")
      this.log("info", `QQ ${uin} 的 OneBotv11 注册已恢复`)
    } catch (err) {
      this.log("warn", `恢复 QQ ${uin} 的 OneBotv11 注册失败：${err.message}`)
    }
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
    this.captureBots()
    this.connectHandler = data => this.rememberBot(data?.self_id, data?.bot)
    this.host.on("connect", this.connectHandler)
    this.syncTask = this.runSync()
    this.onLoad?.(this)
  }
  async runSync() {
    const signal = this.controller.signal
    let failures = 0
    while (!signal.aborted) {
      let wait = this.config.syncIntervalMs
      try {
        const rows = await this.syncAccounts()
        await this.guardBots(rows)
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
    if (row?.uin) {
      try {
        this.ensureSlotFree(row.uin)
      } catch (err) {
        return Promise.reject(err)
      }
    }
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

  async waitForOneBot(row, connection, cancelSignal) {
    const timeout = AbortSignal.timeout(this.config.oneBot.connectTimeoutSeconds * 1000)
    const signal = AbortSignal.any([this.controller.signal, timeout, cancelSignal].filter(Boolean))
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
      if (!timeout.aborted || this.controller.signal.aborted || cancelSignal?.aborted) throw err
    }
    throw new Error(
      "QQ 已登录，OneBot 配置已保存，但尚未确认 Yunzai 接入；请检查云崽是否已重启、OneBotv11 入口及连接地址，可用 #Tong状态 查看",
    )
  }

  login(
    {
      target = "",
      protocol,
      uin,
      password,
      key,
      requesterId,
      messageKey,
      messageTtl = 300000,
      hooks,
      stopOnCancel = false,
    },
    send,
  ) {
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
    const request = { target, protocol, uin, password, key, requesterId, hooks, stopOnCancel }
    if (this.loginResumes.has(key)) return this.loginResumes.get(key)
    if (this.pending.has(key)) {
      const session = this.loginTasks.get(key)
      if (!session) return this.pending.get(key)
      const resume = this.resumeLogin(request, send, session).finally(() => {
        if (this.loginResumes.get(key) === resume) this.loginResumes.delete(key)
      })
      this.loginResumes.set(key, resume)
      return resume
    }
    return this.startLogin(request, send)
  }

  startLogin(request, send) {
    this.controller.signal.throwIfAborted()
    const { key, target, protocol, uin, password, hooks, stopOnCancel } = request
    const controller = new AbortController()
    const session = {
      target,
      protocol,
      uin,
      passwordLogin: password !== undefined,
      controller,
      signal: AbortSignal.any([this.controller.signal, controller.signal]),
      key,
      send,
      hooks: hooks || null,
      stopOnCancel: Boolean(stopOnCancel),
      busy: false,
      submittedId: null,
    }
    this.loginTasks.set(key, session)
    const promise = this.loginFlow(
      { ...request, requestedAt: new Date() },
      message => session.send(message),
      session,
    ).finally(() => {
      if (this.pending.get(key) === promise) this.pending.delete(key)
      if (this.loginTasks.get(key) === session) this.loginTasks.delete(key)
    })
    this.pending.set(key, promise)
    return promise
  }

  async resumeLogin(request, send, session) {
    this.controller.signal.throwIfAborted()
    const sameTarget =
      !request.target ||
      [session.target, session.instanceId, String(session.uin)].includes(request.target)
    const sameProtocol =
      !request.protocol ||
      resolveProtocol(request.protocol) ===
        (session.profile ?? resolveProtocol(session.protocol ?? this.config.defaultProtocol))
    const sameMethod =
      request.password === undefined ||
      (session.passwordLogin && String(request.uin) === String(session.uin))
    if (!sameTarget || !sameProtocol || !sameMethod)
      return this.restartLogin(request, send, session, false)
    if (session.signal.aborted) return this.restartLogin(request, send, session)
    // 仍在准备阶段时不发过渡提示，首个二维码或验证提示会紧随其后。
    if (!session.ready) {
      session.send = send
      return
    }
    const signal = AbortSignal.any([
      this.controller.signal,
      AbortSignal.timeout(this.config.requestTimeoutMs),
    ])
    const row = (await this.api.instances({ signal })).find(item => item.id === session.instanceId)
    if (this.loginTasks.get(request.key) !== session)
      return this.restartLogin(request, send, session)
    if (!row || row.error || row.transferSuspended || (!row.online && !row.connected))
      return this.restartLogin(request, send, session)
    let message
    if (row.online) message = "QQ 已登录，正在确认 OneBot 接入"
    else if (!session.busy) {
      if (session.passwordLogin && row.state?.startsWith("waiting-for-")) {
        const { challenge } = await this.api.verification(row.id, signal)
        if (
          !challenge &&
          session.challengeExpiresAt <= Date.now() &&
          session.submittedId !== session.challengeId
        )
          return this.restartLogin(request, send, session)
        if (challenge) {
          if (challenge.expiresAt <= Date.now()) return this.restartLogin(request, send, session)
          session.challengeId = challenge.id
          session.challengeExpiresAt = challenge.expiresAt
          if (challenge.kind === "captcha" && this.config.captchaAuto && !session.captcha?.error) {
            const running = session.captcha?.id === challenge.id
            message = captchaAutoMessage(challenge, session.uin, this.config.captchaPageBase)
            // 轮询中只重发链接；尚未轮询时由本条回复给出链接，轮询不再重复推送。
            if (!running) this.watchCaptcha(session, challenge, signal, { notify: false })
          } else {
            const fallback = this.captchaFallback(session)
            message = await verificationMessage(challenge, session.uin)
            if (fallback) message = `${fallback}\n${message}`
          }
        }
      }
      if (
        !message &&
        (!session.passwordLogin || ["waiting-for-scan", "waiting-for-confirm"].includes(row.state))
      ) {
        let qr
        try {
          qr = await this.api.qr(row.id, signal)
        } catch (err) {
          if (err.status === 404 || err.status === 409)
            return this.restartLogin(request, send, session)
          throw err
        }
        if (qr) message = ["机器人QQ 摄像头 扫码登录", { type: "image", file: qr }]
      }
    }
    session.send = send
    if (message) return send(message)
  }

  // 登录任务内查询第三方 Ticket：确认接口空闲后提示验证页，再用 ticket/randstr 自动提交。
  watchCaptcha(session, challenge, signal, { notify = true } = {}) {
    if (!this.config.captchaAuto || session.captcha?.id === challenge.id) return
    let ticketUrl
    try {
      ticketUrl = captchaTicketUrl(challenge, session.uin, this.config.captchaApiUrl)
    } catch (err) {
      // 拿不到有效勾选链接时放弃自动获取，保留手动提交路径。
      session.captcha = { id: challenge.id, error: err.message }
      void session.hooks?.onChallenge?.({
        challenge,
        auto: false,
        uin: session.uin,
        fallbackError: err.message,
      })
      return
    }
    const task = { id: challenge.id, error: "", promise: null }
    session.captcha = task
    task.promise = (async () => {
      let failures = 0
      let pending = notify
      const deadline = Math.min(
        challenge.expiresAt || Infinity,
        Date.now() + this.config.captchaTimeoutSeconds * 1000,
      )
      const wait = () =>
        delay(
          Math.min(this.config.captchaPollIntervalMs ?? 2500, Math.max(0, deadline - Date.now())),
          undefined,
          { signal },
        ).catch(() => {})
      while (Date.now() < deadline && session.captcha === task) {
        let body
        try {
          const response = await this.fetch(ticketUrl, {
            signal: AbortSignal.any([signal, AbortSignal.timeout(10000)].filter(Boolean)),
            redirect: "error",
          })
          if (!response.ok) throw new Error(`HTTP ${response.status}`)
          body = await response.json()
          failures = 0
        } catch (err) {
          if (signal.aborted) throw new DOMException("登录任务已结束", "AbortError")
          if (++failures > this.config.captchaRetry) {
            task.error = err.message
            try {
              await session.hooks?.onChallenge?.({
                challenge,
                auto: false,
                uin: session.uin,
                fallbackError: err.message,
              })
              const manual = await verificationMessage(challenge, session.uin)
              await session.send(
                `${`自动获取 Ticket 失败（${err.message}），请手动完成验证。`}\n${manual}`,
              )
            } catch {}
            return
          }
          await wait()
          continue
        }
        const answer = captchaTicket(body)
        if (answer) {
          if (pending) {
            pending = false
            await session.hooks?.onChallenge?.({ challenge, auto: true, uin: session.uin })
            await session.send(
              captchaAutoMessage(challenge, session.uin, this.config.captchaPageBase),
            )
          }
          if (session.captcha === task)
            await this.verifyLogin(session.key, `${answer.ticket} ${answer.randstr}`, session.send)
          return
        }
        // status "0" 表示当前空闲，此时再让用户打开验证页。
        if (pending) {
          pending = false
          await session.hooks?.onChallenge?.({ challenge, auto: true, uin: session.uin })
          await session.send(
            captchaAutoMessage(challenge, session.uin, this.config.captchaPageBase),
          )
        }
        await wait()
      }
    })().catch(err => {
      if (err.name !== "AbortError") task.error = err.message
    })
  }
  captchaFallback(session) {
    const error = session.captcha?.error
    session.captcha = null
    return error ? `自动获取 Ticket 失败（${error}），请手动完成验证。` : ""
  }
  async restartLogin(request, send, session, same = true) {
    session.restarting = true
    session.controller.abort(new DOMException("旧登录任务已结束，正在重新开始", "AbortError"))
    await this.pending.get(request.key)?.catch(() => {})
    this.controller.signal.throwIfAborted()
    if (session.cleanupError)
      throw new Error(`旧登录任务清理失败，无法重新开始：${session.cleanupError.message}`)
    if (same && session.passwordLogin && request.password === undefined)
      return send("原密码登录任务已结束，请重新发送 #QQ登录QQ号:密码")
    let target = request.target
    if (same) {
      const rows = await this.api.instances({ signal: this.controller.signal })
      const row = rows.find(item => item.id === session.instanceId)
      if (!target) target = row?.id ?? ""
      else if (!row && [session.instanceId, session.target].includes(target)) target = ""
    }
    await send("原登录任务已结束，正在重新开始登录")
    const login = this.startLogin(
      { ...request, target, protocol: request.protocol ?? (same ? session.profile : undefined) },
      send,
    )
    this.loginResumes.delete(request.key)
    return login
  }

  async loginFlow(
    { target, protocol, uin, password, key, requesterId, requestedAt },
    send,
    session,
  ) {
    const passwordLogin = password !== undefined
    if (
      passwordLogin &&
      (!/^[1-9][0-9]{3,9}$/.test(String(uin)) ||
        typeof password !== "string" ||
        !password ||
        password.includes("\0") ||
        Buffer.byteLength(password) > 256)
    )
      throw new Error("请输入有效 QQ 号和 1～256 个 UTF-8 字节的密码")
    let signal = this.controller.signal
    let timeout
    const rows = await this.api.instances({ signal })
    const lookup = target || (passwordLogin ? String(uin) : "")
    const matches = lookup
      ? rows.filter(row => row.id === lookup || String(row.uin) === lookup)
      : []
    const requestedProfile = protocol ? resolveProtocol(protocol) : undefined
    let row =
      matches.find(row => !requestedProfile || row.profile === requestedProfile) ?? matches[0]
    if (target && !row && !passwordLogin) throw new Error("未找到对应账号，请查看 #Tong账号")
    if (passwordLogin) this.ensureSlotFree(uin)
    const profile = protocol
      ? resolveProtocol(protocol)
      : (row?.profile ?? resolveProtocol(this.config.defaultProtocol))
    if (row && row.profile !== profile)
      throw new Error("已有实例不能跨协议复用；请用 #QQ登录 协议 新建实例")
    session.profile = profile
    let created = false
    if (!row) {
      if (this.config.instanceIds.length)
        throw new Error("已配置实例白名单，请先在管理台创建实例并加入 instanceIds")
      created = true
      row = await this.api.create(loginInstanceName(requesterId, requestedAt), profile, signal)
    }
    if (!this.selected(row)) throw new Error("此实例不在 instanceIds 中")
    if (row.transferSuspended) throw new Error("实例已迁移并挂起，请先在管理台处理恢复")
    if (row.uin) this.ensureSlotFree(row.uin)
    const instanceId = row.id
    if (this.instanceLocks.has(instanceId))
      throw new Error("此实例正在登录，请等待当前登录任务结束")
    if (passwordLogin && row.uin && String(row.uin) !== String(uin))
      throw new Error("登录 QQ 与目标账号不一致")
    if (passwordLogin && !row.online && row.connected)
      throw new Error("此实例已有登录任务，请先在 Tong.Bot 管理台停止")
    this.instanceLocks.add(instanceId)
    const previouslyLoggedIn = Boolean(row.online || row.hasTickets)
    let qqLoggedIn = Boolean(row.online)
    const cancelled = session.controller
    session.instanceId = instanceId
    signal = session.signal
    let passwordAttempted = false
    if (passwordLogin) this.verifications.set(key, session)
    await session.hooks?.onState?.({
      phase: passwordLogin ? "authenticating" : "waiting-qr",
      instanceId,
      profile,
      uin: row.uin ? String(row.uin) : String(uin || ""),
      nickname: row.nickname || "",
    })
    try {
      if (passwordLogin) {
        try {
          if (!row.online) {
            passwordAttempted = true
            try {
              await this.api.passwordLogin(instanceId, String(uin), password, signal)
            } catch (err) {
              // 明确被服务端拒绝时，不能停止其他调用已启动的登录任务。
              if (err.status >= 400 && err.status < 500) passwordAttempted = false
              throw err
            }
          }
        } finally {
          password = undefined
        }
      } else if (!row.online && !row.connected) await this.api.command(instanceId, "start", signal)
      const deadline = Date.now() + this.config.loginTimeoutSeconds * 1000
      timeout = AbortSignal.timeout(this.config.loginTimeoutSeconds * 1000)
      signal = AbortSignal.any([this.controller.signal, timeout, cancelled.signal])
      session.ready = true
      session.signal = signal
      let qrHash = ""
      let challengeId = null
      while (Date.now() < deadline) {
        signal.throwIfAborted()
        row = (await this.api.instances({ signal })).find(item => item.id === instanceId)
        if (!row) throw new Error("登录实例已被删除")
        if (row.online) {
          qqLoggedIn = true
          session.ready = true
          session.signal = this.controller.signal
          signal = this.controller.signal
          await session.hooks?.onChallenge?.(null)
          await session.hooks?.onQr?.(null)
          await session.hooks?.onState?.({
            phase: "connecting-onebot",
            instanceId,
            profile,
            uin: String(row.uin || uin || ""),
            nickname: row.nickname || "",
          })
          const connection = await this.ensureConnection(row)
          await this.waitForOneBot(row, connection, cancelled.signal)
          const message = await this.loginSuccessMessage()
          signal.throwIfAborted()
          await send(message)
          return row
        }
        if (row.error) throw new Error(String(row.error))
        if (passwordLogin) {
          if (row.state?.startsWith("waiting-for-")) {
            const { challenge } = await this.api.verification(instanceId, signal)
            if (challenge && challenge.id !== challengeId && challenge.expiresAt > Date.now()) {
              session.challengeId = challenge.id
              session.challengeExpiresAt = challenge.expiresAt
              if (challenge.kind === "captcha" && this.config.captchaAuto) {
                // 自动模式只拉起轮询，由轮询任务统一发验证页与提交结果。
                this.watchCaptcha(session, challenge, signal)
                challengeId = challenge.id
                continue
              }
              const fallback = this.captchaFallback(session)
              await session.hooks?.onChallenge?.({
                challenge,
                auto: false,
                uin,
                fallbackError: fallback,
              })
              const message = await verificationMessage(challenge, uin)
              signal.throwIfAborted()
              await send(fallback ? `${fallback}\n${message}` : message)
              challengeId = challenge.id
            }
          } else if (challengeId) {
            challengeId = null
            await session.hooks?.onChallenge?.(null)
            await session.hooks?.onState?.({
              phase: "authenticating",
              instanceId,
              profile,
              uin: String(row.uin || uin || ""),
              nickname: row.nickname || "",
              state: row.state,
            })
          }
        }
        if (
          !passwordLogin ||
          row.state === "waiting-for-scan" ||
          row.state === "waiting-for-confirm"
        ) {
          if (row.state === "waiting-for-confirm") {
            await session.hooks?.onState?.({
              phase: "waiting-confirm",
              instanceId,
              profile,
              uin: String(row.uin || uin || ""),
              nickname: row.nickname || "",
              state: row.state,
            })
          }
          const qr = await this.api.qr(instanceId, signal)
          if (qr) {
            const hash = createHash("sha256").update(qr).digest("hex")
            if (hash !== qrHash) {
              await session.hooks?.onQr?.({ buffer: qr, hash, state: row.state })
              await send(["机器人QQ 摄像头 扫码登录", { type: "image", file: qr }])
              qrHash = hash
            }
          }
        }
        await delay(
          Math.min(this.config.pollIntervalMs, Math.max(0, deadline - Date.now())),
          undefined,
          { signal },
        )
      }
      throw new Error(passwordLogin ? "密码登录等待超时" : "扫码等待超时")
    } catch (error) {
      const err =
        cancelled.signal.aborted && !this.controller.signal.aborted
          ? cancelled.signal.reason
          : timeout?.aborted && !qqLoggedIn && !this.controller.signal.aborted
            ? new Error(passwordLogin ? "密码登录等待超时" : "扫码等待超时")
            : error instanceof Error
              ? error
              : new Error(String(error))
      if (
        (passwordAttempted || ((session.restarting || session.stopOnCancel) && !passwordLogin)) &&
        !qqLoggedIn
      ) {
        try {
          const stopSignal = AbortSignal.timeout(5000)
          const current = (await this.api.instances({ signal: stopSignal })).find(
            item => item.id === instanceId,
          )
          if (current?.online) qqLoggedIn = true
          else if (current?.connected) await this.api.command(instanceId, "stop", stopSignal)
        } catch (stopError) {
          session.cleanupError = stopError
          this.log("error", `登录任务停止失败：${stopError.message}`)
          err.message += "；登录任务未能停止，请在 Tong.Bot 管理台检查"
        }
      }
      if (!previouslyLoggedIn && !qqLoggedIn && (!passwordLogin || created)) {
        try {
          qqLoggedIn = await this.cleanupFailedInstance(instanceId)
        } catch (cleanupError) {
          session.cleanupError = cleanupError
          this.log("error", `失败登录实例 ${instanceId} 清理失败：${cleanupError.message}`)
          err.message += "；失败实例未能删除，请检查 Tong.Bot 管理服务"
        }
      }
      err.qqLoggedIn = qqLoggedIn
      throw err
    } finally {
      this.instanceLocks.delete(instanceId)
      if (this.verifications.get(key) === session) this.verifications.delete(key)
    }
  }

  async verifyLogin(key, input, send) {
    const session = this.verifications.get(key)
    if (!session || session.controller.signal.aborted)
      throw new Error("当前会话没有待处理的密码登录任务")
    if (session.busy) throw new Error("验证结果正在提交，请稍候")
    session.busy = true
    try {
      const { instanceId, signal } = session
      signal.throwIfAborted()
      const { challenge } = await this.api.verification(instanceId, signal)
      if (!challenge) throw new Error("正在等待 QQ 返回下一步验证，请稍候")
      if (Date.now() >= challenge.expiresAt) throw new Error("本次验证已过期，请重新登录")
      if (!input.trim()) return send(await verificationMessage(challenge, session.uin))
      if (session.submittedId === challenge.id) throw new Error("此验证已提交，请等待下一步提示")
      const answer = verificationAnswer(challenge, input)
      await this.api.verify(instanceId, challenge.id, answer, signal)
      session.submittedId = challenge.id
      if (challenge.kind === "captcha") session.captcha = null
    } finally {
      session.busy = false
    }
  }

  cancelLogin(key) {
    const session = this.verifications.get(key)
    if (!session) throw new Error("当前会话没有待处理的密码登录任务")
    session.controller.abort(new Error("密码登录已取消"))
    return this.pending.get(key)?.catch(() => {})
  }

  cancelSession(key, reason = "登录已取消") {
    const session = this.loginTasks.get(key)
    if (!session) return Promise.resolve()
    session.controller.abort(new Error(reason))
    return this.pending.get(key)?.catch(() => {})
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
    if (this.connectHandler) this.host.off?.("connect", this.connectHandler)
    this.active = false
    this.controller.abort()
    this.host.off("exit", this.exitHandler)
    this.closing = (async () => {
      try {
        await Promise.allSettled([
          this.syncTask,
          this.syncPromise,
          ...this.pending.values(),
          ...this.loginResumes.values(),
          ...this.connectionTasks.values(),
        ])
      } finally {
        this.api.close()
        this.loginMessages.clear()
        this.instanceLocks.clear()
        this.verifications.clear()
        this.loginTasks.clear()
        this.loginResumes.clear()
        this.restoreCooldown.clear()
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
