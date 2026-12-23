import { createHash } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"
import TongApi from "../core/api.js"
import { duplicateLogin, selectInstance } from "../core/login.js"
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

// 消息已经交给外部适配器后无法撤回，但取消登录不能依赖其回复 Promise 结束。
async function sendUntilCancelled(send, message, signal) {
  signal.throwIfAborted()
  let abort
  const cancelled = new Promise((_, reject) => {
    abort = () => reject(signal.reason)
    signal.addEventListener("abort", abort, { once: true })
  })
  try {
    return await Promise.race([send(message), cancelled])
  } finally {
    signal.removeEventListener("abort", abort)
  }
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
  loginQueue = Promise.resolve()
  loginMessages = new Map()
  instanceLocks = new Map()
  loginFlows = new Set()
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
      if (own && own.kind !== "reverse_ws")
        throw new Error(`连接名 ${body.name} 已被其他连接类型使用，请更换 oneBot.name`)
      // 实例级同名连接不等于插件拥有的全局连接，不自动迁移、覆盖或删除。
      if (!own && connections.some(item => item.instanceId !== "*" && matchesName(item)))
        throw new Error(`存在同名实例连接 ${body.name}，已保留原配置，请在管理台确认后配置全局连接`)
      const target = own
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
      if (!unchanged)
        this.log("info", `Tong.Bot 全局 OneBot 反向 WS 配置已${target ? "更新" : "创建"}`)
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

  oneBotReady(row, connection) {
    const status = connectionStatus(connection, row.id)
    const bot = this.host[row.uin]
    return status?.instanceId === row.id && status.online !== false &&
      (status.uin == null || String(status.uin) === String(row.uin)) &&
      (status.connected ?? (status.state === "connected")) === true &&
      isOneBotBot(bot) && bot.ws?.readyState === 1 &&
      String(bot.info?.user_id) === String(row.uin) &&
      this.host.uin?.some?.(id => String(id) === String(row.uin))
  }

  async waitForOneBot(row, connection, cancelSignal) {
    const timeout = AbortSignal.timeout(this.config.oneBot.connectTimeoutSeconds * 1000)
    const signal = AbortSignal.any([this.controller.signal, timeout, cancelSignal].filter(Boolean))
    const deadline = Date.now() + this.config.oneBot.connectTimeoutSeconds * 1000
    let status = connectionStatus(connection, row.id)
    try {
      while (Date.now() < deadline) {
        signal.throwIfAborted()
        if (this.oneBotReady(row, connection)) return connection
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
      receipt,
      messageTtl = 300000,
      hooks,
      stopOnCancel = false,
      scan = false,
    },
    send,
  ) {
    this.load()
    if (!this.active) return Promise.reject(new Error("Tong 插件已禁用，请在配置中启用"))
    if (duplicateLogin(this.loginMessages, messageKey, receipt, messageTtl)) return Promise.resolve()
    const request = { target, protocol, uin, password, key, requesterId, hooks, stopOnCancel, scan }
    // 只排队处理选实例和交接。网络登录、扫码、等待验证在队列外独立进行。
    const launch = this.loginQueue.then(() => this.prepareLogin(request, send))
    this.loginQueue = launch.then(() => {}, () => {})
    return launch.then(({ task }) => task)
  }

  async prepareLogin(request, send) {
    const { key, target, protocol, uin, password, hooks, stopOnCancel } = request
    const signal = this.controller.signal
    signal.throwIfAborted()
    hooks?.checkActive?.()
    const passwordLogin = password !== undefined
    if (passwordLogin && (!/^[1-9][0-9]{3,9}$/.test(String(uin)) || Number(uin) > 0xffffffff ||
      typeof password !== "string" || !password || password.includes("\0") || Buffer.byteLength(password) > 256))
      throw new Error("请输入有效 QQ 号和 1～256 个 UTF-8 字节的密码")
    const lookup = target || (passwordLogin ? String(uin) : "")
    const requested = protocol || passwordLogin
      ? resolveProtocol(protocol || this.config.defaultProtocol)
      : undefined
    const rows = await this.api.instances({ signal })
    const row = selectInstance(rows, lookup, { profile: requested, selected: item => this.selected(item) })
    if (!row && this.config.instanceIds.length)
      throw new Error("已配置实例白名单，请先在管理台创建实例并加入 instanceIds")
    const targetUin = /^[1-9][0-9]{3,9}$/.test(target) ? String(target) : ""
    if (Number(targetUin) > 0xffffffff) throw new Error("请输入有效 QQ 号")
    if (passwordLogin && ((row?.uin && String(row.uin) !== String(uin)) || (targetUin && targetUin !== String(uin))))
      throw new Error("登录 QQ 与目标账号不一致")
    const owner = String(row?.uin || targetUin || (passwordLogin ? uin : ""))
    if (owner) this.ensureSlotFree(owner)
    const profile = row?.profile ?? requested ?? resolveProtocol(this.config.defaultProtocol)
    const previous = [...this.loginTasks.values()].filter(old => old.key === key ||
      (owner && old.owner === owner) || (row && old.instanceId === row.id))
    hooks?.checkActive?.()
    for (const old of previous) {
      // 同实例直接交给后端原子替换，禁止旧任务再发 stop 或删除该实例。
      old.handoff = Boolean(row && old.instanceId === row.id)
      old.restarting = true
      // 跨实例交接先派发受保护的停止请求，不依赖旧任务的回复/钩子返回。
      const current = rows.find(item => item.id === old.instanceId)
      if (!old.handoff && old.attemptId && current?.loginAttemptId === old.attemptId &&
        current.connected && !current.online && !current.transferSuspended) {
        old.stopTask = this.api.command(old.instanceId, "stop", AbortSignal.timeout(5000), old.attemptId)
          .then(() => null, error => error)
      }
      this.loginTasks.delete(old.key)
      old.controller.abort(new DOMException("已由新的登录请求替换", "AbortError"))
    }
    // 不等待旧任务退出。其清理请求由后端按编号裁定，不得占住其他账号的队列。
    signal.throwIfAborted()
    hooks?.checkActive?.()
    const controller = new AbortController()
    const session = {
      owner,
      profile,
      uin,
      passwordLogin,
      created: false,
      controller,
      signal: AbortSignal.any([this.controller.signal, controller.signal]),
      key,
      send: message => sendUntilCancelled(send, message, session.signal),
      hooks: hooks || null,
      stopOnCancel: Boolean(stopOnCancel),
      busy: false,
      submittedId: null,
    }
    this.loginTasks.set(key, session)
    const promise = this.loginFlow(
      { ...request, row, requestedAt: new Date() },
      session.send,
      session,
    ).finally(() => {
      this.loginFlows.delete(promise)
      if (this.pending.get(key) === promise) this.pending.delete(key)
      if (this.loginTasks.get(key) === session) this.loginTasks.delete(key)
    })
    this.loginFlows.add(promise)
    this.pending.set(key, promise)
    return { task: promise }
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
          if (!signal.aborted && session.captcha === task)
            await this.verifyLogin(session.key, `${answer.ticket} ${answer.randstr}`, session.send, session, challenge.id)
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
  async loginFlow({ row, scan, uin, password, key, requesterId, requestedAt }, send, session) {
    const passwordLogin = password !== undefined
    const { profile } = session
    let signal = session.signal
    let timeout
    if (!row) {
      // 创建是写操作，等待返回实例 ID 才能安全回收被替换的空实例。
      row = await this.api.create(loginInstanceName(requesterId, requestedAt), profile, this.controller.signal)
      session.created = true
      session.cleanupId = row.cleanupId
    }
    const instanceId = row.id
    this.instanceLocks.set(instanceId, session)
    let qqLoggedIn = Boolean(row.online)
    const cancelled = session.controller
    session.instanceId = instanceId
    const attached = Boolean(row.online)
    if (attached) session.attemptId = row.loginAttemptId
    try {
      signal.throwIfAborted()
      await session.hooks?.onState?.({
        phase: passwordLogin ? "authenticating" : "waiting-qr",
        instanceId, profile, uin: session.owner, nickname: row.nickname || "",
      })
      signal.throwIfAborted()
      if (!row.online) {
        const renew = row.hasTickets && (scan || row.pendingLogin ||
          ["fetching-qr", "waiting-for-scan", "waiting-for-confirm", "waiting-for-confirmation"].includes(row.state) ||
          ["LOGIN_QR_REQUIRED", "TONG_SIGN_FRESH_QR_REQUIRED", "EASY_LOGIN_A1_MISSING", "SSO_AUTHENTICATION_MISMATCH", "QR_EXPIRED", "QR_CANCELLED"].includes(row.error))
        // 不取消在途写请求：先取得后端分配的任务编号，再决定本次能否清理。
        const result = passwordLogin
          ? await this.api.passwordLogin(instanceId, String(uin), password, this.controller.signal)
          : await this.api.command(instanceId, renew ? "renew-qr" : "start", this.controller.signal, undefined, session.owner)
        session.attemptId = result?.loginAttemptId
        signal.throwIfAborted()
        if (!session.attemptId) throw new Error("Tong.Bot 未返回登录任务编号，请更新管理服务")
        if (passwordLogin) this.verifications.set(key, session)
      }
      password = undefined
      const deadline = Date.now() + this.config.loginTimeoutSeconds * 1000
      timeout = AbortSignal.timeout(this.config.loginTimeoutSeconds * 1000)
      signal = AbortSignal.any([this.controller.signal, timeout, cancelled.signal])
      session.signal = signal
      let qrHash = ""
      let challengeId = null
      while (Date.now() < deadline) {
        signal.throwIfAborted()
        row = (await this.api.instances({ signal })).find(item => item.id === instanceId)
        signal.throwIfAborted()
        this.checkLoginRow(row, session)
        if (attached && !row.online) throw new Error("QQ 已离线，未确认登录成功")
        if (row.online && row.uin) {
          qqLoggedIn = true
          session.owner = String(row.uin)
          if (this.verifications.get(key) === session) this.verifications.delete(key)
          signal = session.signal = AbortSignal.any([this.controller.signal, cancelled.signal])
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
          // 离线时 OneBot 可以保留心跳，不能用等待前的在线快照或汇总状态报成功。
          signal.throwIfAborted()
          const connections = await this.api.connections({ signal })
          const current = connections.find(item => item.id === connection.id)
          const rows = await this.api.instances({ signal })
          signal.throwIfAborted()
          const latest = rows.find(item => item.id === instanceId)
          this.checkLoginRow(latest, session)
          if (!latest.online || !latest.uin) throw new Error("QQ 已离线，未确认登录成功")
          if (!this.oneBotReady(latest, current)) throw new Error("OneBot 或 Yunzai 注册已断开，未确认登录成功")
          await send(this.loginSuccessMessage(rows))
          return latest
        }
        if (row.error) throw new Error(String(row.error))
        if (row.connected === false && row.state === "stopped")
          throw new DOMException("登录任务已停止或被替换", "AbortError")
        if (passwordLogin) {
          if (row.state?.startsWith("waiting-for-")) {
            const { challenge } = await this.api.verification(instanceId, signal, session.attemptId)
            signal.throwIfAborted()
            if (challenge && challenge.id !== challengeId && challenge.expiresAt > Date.now()) {
              session.challengeId = challenge.id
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
        const confirming = ["waiting-for-confirmation", "waiting-for-confirm"].includes(row.state)
        if (!passwordLogin || row.state === "waiting-for-scan" || confirming) {
          if (confirming) {
            await session.hooks?.onState?.({
              phase: "waiting-confirm",
              instanceId,
              profile,
              uin: String(row.uin || uin || ""),
              nickname: row.nickname || "",
              state: row.state,
            })
          }
          const qr = await this.api.qr(instanceId, signal, session.attemptId)
          signal.throwIfAborted()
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
      if (!session.handoff && !qqLoggedIn && (session.attemptId || session.created)) {
        try {
          const stopError = await session.stopTask
          if (stopError) throw stopError
          const cleanup = AbortSignal.timeout(5000)
          const current = (await this.api.instances({ signal: cleanup })).find(item => item.id === instanceId)
          if (current?.online) qqLoggedIn = true
          else if (current && !session.handoff && !current.transferSuspended) {
            const owned = session.attemptId && current.loginAttemptId === session.attemptId
            const unused = !session.attemptId && !current.loginAttemptId && !current.connected && session.cleanupId
            if (!session.stopTask && owned && current.connected && (passwordLogin || session.restarting || session.stopOnCancel))
              await this.api.command(instanceId, "stop", cleanup, session.attemptId)
            if (!session.handoff && session.created && (owned || unused) &&
              current.pendingLogin === true && !current.uin && !current.hasTickets)
              await this.api.deleteInstance(instanceId, cleanup, session.attemptId || session.cleanupId)
          }
        } catch (cleanupError) {
          if (cleanupError.status !== 404 && cleanupError.code !== "LOGIN_ATTEMPT_CHANGED" && cleanupError.code !== "ACCOUNT_ALREADY_ONLINE") {
            this.log("error", `登录实例 ${instanceId} 清理失败：${cleanupError.message}`)
            err.message += "；失败实例未能删除或停止，请检查 Tong.Bot 管理服务"
          }
        }
      }
      if (err.code === "LOGIN_ATTEMPT_CHANGED") throw new DOMException("已由新的登录请求替换", "AbortError")
      err.qqLoggedIn = qqLoggedIn
      throw err
    } finally {
      if (!cancelled.signal.aborted) cancelled.abort()
      if (this.instanceLocks.get(instanceId) === session) this.instanceLocks.delete(instanceId)
      if (this.verifications.get(key) === session) this.verifications.delete(key)
    }
  }

  async verifyLogin(key, input, send, expectedSession, expectedChallenge) {
    const session = this.verifications.get(key)
    if (expectedSession && session !== expectedSession) return
    if (!session?.attemptId || session.controller.signal.aborted)
      throw new Error("当前会话没有待处理的密码登录任务")
    if (session.busy) throw new Error("验证结果正在提交，请稍候")
    session.busy = true
    try {
      const { instanceId, signal } = session
      signal.throwIfAborted()
      const { challenge } = await this.api.verification(instanceId, signal, session.attemptId)
      signal.throwIfAborted()
      if (this.verifications.get(key) !== session || (expectedChallenge && challenge?.id !== expectedChallenge)) return
      if (!challenge) throw new Error("正在等待 QQ 返回下一步验证，请稍候")
      if (Date.now() >= challenge.expiresAt) throw new Error("本次验证已过期，请重新登录")
      if (!input.trim()) return sendUntilCancelled(send, await verificationMessage(challenge, session.uin), signal)
      if (session.submittedId === challenge.id) throw new Error("此验证已提交，请等待下一步提示")
      const answer = verificationAnswer(challenge, input)
      await this.api.verify(instanceId, challenge.id, answer, signal, session.attemptId)
      session.submittedId = challenge.id
      if (challenge.kind === "captcha") session.captcha = null
    } finally {
      session.busy = false
    }
  }

  cancelLogin(key) {
    const session = this.loginTasks.get(key)
    if (!session?.passwordLogin) throw new Error("当前会话没有待处理的密码登录任务")
    session.controller.abort(new Error("密码登录已取消"))
    return this.pending.get(key)?.catch(() => {})
  }

  cancelSession(key, reason = "登录已取消") {
    const session = this.loginTasks.get(key)
    if (!session) return Promise.resolve()
    session.controller.abort(new Error(reason))
    return this.pending.get(key)?.catch(() => {})
  }

  checkLoginRow(row, session) {
    if (!row) throw new Error("登录实例已被删除")
    if ((row.loginAttemptId ?? null) !== (session.attemptId ?? null))
      throw new DOMException("已由新的登录请求替换", "AbortError")
    if (row.transferSuspended) throw new Error("实例已迁移并挂起，请先在管理台处理恢复")
    if (session.owner && row.uin && String(row.uin) !== session.owner)
      throw new Error("登录 QQ 与目标账号不一致")
  }

  loginSuccessMessage(rows) {
    const accounts = new Set(
      rows
        .filter(row => this.selected(row) && row.uin && (row.online || row.hasTickets))
        .map(row => String(row.uin)),
    )
    return `登录成功，共 ${accounts.size} 个账号`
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
          ...this.loginFlows,
          this.loginQueue,
          ...this.connectionTasks.values(),
        ])
      } finally {
        this.api.close()
        this.loginMessages.clear()
        this.instanceLocks.clear()
        this.verifications.clear()
        this.loginTasks.clear()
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
