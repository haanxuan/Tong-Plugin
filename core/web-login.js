import { createServer } from "node:http"
import { createHash, randomBytes, timingSafeEqual } from "node:crypto"
import fs from "node:fs/promises"
import { profiles, resolveProtocol, validateWebLoginConfig } from "./config.js"
import { translateStatus } from "./errors.js"
import { formatWebChallenge } from "./verification.js"

const terminalStates = new Set(["online", "failed", "cancelled", "expired"])
const digest = value => createHash("sha256").update(value).digest()
const matches = (value, hash) => typeof value === "string" && timingSafeEqual(digest(value), hash)
const httpError = (status, message) => Object.assign(new Error(message), { status })

const staticAssets = new Map([
  ["/", { file: "index.html", type: "text/html; charset=utf-8" }],
  ["/index.html", { file: "index.html", type: "text/html; charset=utf-8" }],
  ["/styles.css", { file: "styles.css", type: "text/css; charset=utf-8" }],
  ["/app.js", { file: "app.js", type: "application/javascript; charset=utf-8" }],
  ["/config.js", { file: "config.js", type: "application/javascript; charset=utf-8" }],
])

const staticCsp =
  "default-src 'self'; img-src 'self' data: https://accounts.qq.com/favicon.ico; style-src 'self'; script-src 'self'; connect-src 'self' http: https:; frame-ancestors 'none'; base-uri 'self'; form-action 'self'"

function formatListenUrl(host, port) {
  const formattedHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host
  return `http://${formattedHost}:${port}`
}

function protocolLabel(value, fallback = "Linux") {
  const profile = resolveProtocol(value ?? fallback)
  for (const [name, target] of Object.entries(profiles)) if (target === profile) return name
  return fallback
}

function readJson(req) {
  if (
    String(req.headers["content-type"] ?? "")
      .split(";")[0]
      .trim()
      .toLowerCase() !== "application/json"
  )
    throw httpError(415, "请使用 application/json 提交请求")
  return new Promise((resolve, reject) => {
    let size = 0
    let finished = false
    const chunks = []
    req.on("data", chunk => {
      if (finished) return
      size += chunk.length
      if (size > 16384) {
        finished = true
        chunks.length = 0
        reject(httpError(413, "请求内容过大"))
      } else chunks.push(chunk)
    })
    req.once("error", err => {
      if (finished) return
      finished = true
      reject(err)
    })
    req.once("end", () => {
      if (finished) return
      finished = true
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"))
        if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error()
        resolve(body)
      } catch {
        reject(httpError(400, "请求必须是有效的 JSON 对象"))
      }
    })
  })
}

const challengeLabels = {
  captcha: "请完成滑块或点选验证",
  device_choice: "请选择安全验证方式",
  device: "请使用原 QQ 扫码授权本次登录",
  phone: "请使用手机 QQ 扫码完成安全验证",
  sms_request: "请选择短信验证或手机 QQ 验证",
  verify_uin: "请核对本次登录的 QQ 号",
  sms: "请输入绑定手机收到的 6 位短信验证码",
  uplink_sms: "请使用绑定手机发送验证短信",
  sms_issue: "短信验证遇到异常，可重试或改用手机 QQ 验证",
  unsupported: "当前验证步骤暂不支持，请在 Tong.Bot 管理台完成验证",
}

// 独立监听的 HTTP + SSE 网页登录服务：同时托管内置前端页面与 API，支持扫码与密码登录。
export default class TongWebLoginServer {
  constructor(runtimeOrAdapter, settings, { log } = {}) {
    this.target = runtimeOrAdapter
    this.settings = validateWebLoginConfig(settings)
    this.accessTokenHash = this.settings.accessToken ? digest(this.settings.accessToken) : null
    this.log =
      log ??
      ((level, message) => {
        const host = this.target?.host
        if (typeof host?.makeLog === "function") host.makeLog(level, message, "Tong")
      })
    this.sessions = new Map()
    this.attempts = new Map()
    this.server = null
    this.timer = null
    this.address = null
    this.stopping = false
  }

  getAdapter() {
    return typeof this.target?.run === "function" ? this.target.adapter : this.target
  }

  runAction(action, options) {
    if (typeof this.target?.run === "function") return this.target.run(action, options)
    return Promise.resolve().then(() => action(this.target))
  }

  async start(port = this.settings.port) {
    if (!this.settings.enabled || this.server) return this
    this.stopping = false
    const server = createServer((req, res) => {
      this.handle(req, res).catch(err => {
        this.log("error", `网页登录请求处理失败：${err.message}`)
        if (!res.headersSent) this.json(res, 500, { error: "服务内部错误" })
        else res.end()
      })
    })
    server.requestTimeout = 15000
    server.headersTimeout = 10000
    server.keepAliveTimeout = 5000
    await new Promise((resolve, reject) => {
      server.once("error", reject)
      server.listen(port, this.settings.host, () => {
        server.off("error", reject)
        resolve()
      })
    })
    const bound = server.address()
    const boundPort = typeof bound === "object" && bound ? bound.port : port
    const boundHost =
      typeof bound === "object" && bound && bound.address ? bound.address : this.settings.host
    this.address = {
      host: boundHost,
      port: boundPort,
      url: formatListenUrl(this.settings.host, boundPort),
    }
    server.on("error", err => this.log("error", `网页登录监听服务错误：${err.message}`))
    this.server = server
    this.timer = setInterval(() => this.sweep(), 1000)
    this.timer.unref?.()
    this.log("info", `网页登录服务已监听 ${this.address.url}`)
    return this
  }

  async stop() {
    this.stopping = true
    clearInterval(this.timer)
    this.timer = null
    for (const record of this.sessions.values()) {
      this.cancelRecord(record, "cancelled", "网页登录服务已关闭")
      for (const client of record.clients) client.end()
    }
    await Promise.allSettled([...this.sessions.values()].map(record => record.task))
    this.sessions.clear()
    this.attempts.clear()
    const server = this.server
    this.server = null
    this.address = null
    if (server) {
      const closed = new Promise(resolve => server.close(resolve))
      server.closeAllConnections?.()
      await closed
    }
  }

  json(res, status, data) {
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" })
    res.end(JSON.stringify(data))
  }

  applyCommonHeaders(res) {
    res.setHeader("Cache-Control", "no-store")
    res.setHeader("X-Content-Type-Options", "nosniff")
    res.setHeader("Referrer-Policy", "no-referrer")
  }

  applyCors(req, res) {
    res.setHeader("Vary", "Origin")
    const origin = req.headers.origin
    if (!origin) return
    if (origin === "null") throw httpError(403, "请通过 HTTP/HTTPS 地址访问网页登录")
    let sameOrigin = false
    try {
      const parsed = new URL(origin)
      sameOrigin =
        ["http:", "https:"].includes(parsed.protocol) &&
        parsed.origin === origin &&
        parsed.host === req.headers.host
    } catch {
      // 非法来源统一拒绝
    }
    if (
      !sameOrigin &&
      !this.settings.allowedOrigins.includes("*") &&
      !this.settings.allowedOrigins.includes(origin)
    )
      throw httpError(403, "此前端来源不在 webLogin.allowedOrigins 白名单中")
    res.setHeader("Access-Control-Allow-Origin", origin)
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS")
    res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type, Last-Event-ID")
    res.setHeader("Access-Control-Max-Age", "600")
  }

  async serveStatic(pathname, method, res) {
    const asset = staticAssets.get(pathname)
    if (!asset) throw httpError(404, "页面不存在")
    if (method !== "GET" && method !== "HEAD") throw httpError(405, "请求方法不支持")
    const fileUrl = new URL(`../web/${asset.file}`, import.meta.url)
    const content = await fs.readFile(fileUrl)
    res.writeHead(200, {
      "Content-Type": asset.type,
      "Content-Length": content.length,
      "X-Frame-Options": "DENY",
      "Content-Security-Policy": staticCsp,
    })
    res.end(method === "HEAD" ? undefined : content)
  }

  async handle(req, res) {
    try {
      this.applyCommonHeaders(res)
      const { pathname } = new URL(req.url || "/", "http://localhost")
      if (!pathname.startsWith("/api/")) {
        if (this.stopping) throw httpError(503, "网页登录服务正在关闭")
        await this.serveStatic(pathname, req.method, res)
        return
      }
      this.applyCors(req, res)
      if (req.method === "OPTIONS") {
        res.writeHead(204)
        res.end()
        return
      }
      if (this.stopping) throw httpError(503, "网页登录服务正在关闭")

      if (pathname === "/api/health" && req.method === "GET") {
        const adapter = this.getAdapter()
        const config = adapter?.config
        return this.json(res, 200, {
          ok: true,
          version: 1,
          ready: Boolean(adapter?.active),
          defaultProtocol: config?.defaultProtocol
            ? protocolLabel(config.defaultProtocol)
            : "Linux",
          protocols: Object.keys(profiles),
          requiresAccessToken: Boolean(this.accessTokenHash),
          captchaAuto: Boolean(config?.captchaAuto ?? true),
        })
      }

      if (pathname === "/api/sessions" && req.method === "POST") {
        this.checkRate(req.socket.remoteAddress || "unknown")
        if (this.accessTokenHash && !matches(this.bearer(req), this.accessTokenHash))
          throw httpError(401, "访问口令错误")
        const body = await readJson(req)
        if (this.stopping) throw httpError(503, "网页登录服务正在关闭")
        const { record, secret } = this.createSession(body)
        return this.json(res, 201, { ...this.snapshot(record), sessionToken: secret })
      }

      const route = /^\/api\/sessions\/([a-f0-9]{32})(?:\/(events|input))?$/.exec(pathname)
      if (!route) throw httpError(404, "接口不存在")
      this.sweep()
      const record = this.sessions.get(route[1])
      if (!record) throw httpError(404, "登录会话不存在或已过期")
      if (!matches(this.bearer(req), record.tokenHash)) throw httpError(401, "会话密钥无效")

      if (!route[2] && req.method === "GET") return this.json(res, 200, this.snapshot(record))
      if (!route[2] && req.method === "DELETE") {
        if (record.state === "connecting-onebot")
          throw httpError(409, "QQ 已登录，正在确认 OneBot 接入，请稍候查看结果")
        this.cancelRecord(record, "cancelled", "已取消本次登录")
        return this.json(res, 200, this.snapshot(record))
      }
      if (route[2] === "events" && req.method === "GET") return this.events(record, res)
      if (route[2] === "input" && req.method === "POST") {
        const body = await readJson(req)
        if (terminalStates.has(record.state) || record.mode !== "password")
          throw httpError(409, "当前没有等待输入的验证步骤")
        if (record.inputBusy) throw httpError(409, "验证操作正在提交，请稍候")
        if (typeof body.text !== "string" || !body.text.trim() || body.text.length > 8192)
          throw httpError(400, "请输入有效的验证内容")
        const text = body.text.trim()
        record.inputBusy = true
        try {
          await this.runAction(
            adapter => adapter.verifyLogin(record.key, text, () => {}),
            { continuation: record.key },
          )
        } catch (err) {
          throw httpError(400, translateStatus(err))
        } finally {
          record.inputBusy = false
        }
        if (!terminalStates.has(record.state)) {
          record.challenge = null
          record.state = "connecting"
          this.message(record, "已提交验证操作，请稍候…")
        }
        return this.json(res, 200, this.snapshot(record))
      }
      throw httpError(405, "请求方法不支持")
    } catch (err) {
      if (!req.complete) req.resume()
      if (!err.status) this.log("error", `网页登录 API 错误：${err.message}`)
      if (!res.headersSent)
        this.json(res, err.status || 500, {
          error: err.status ? err.message : "服务内部错误，请查看插件日志",
        })
      else res.end()
    }
  }

  bearer(req) {
    return /^Bearer (\S+)$/i.exec(req.headers.authorization ?? "")?.[1]
  }

  checkRate(address) {
    const now = Date.now()
    for (const [key, entry] of this.attempts) if (entry.until <= now) this.attempts.delete(key)
    let entry = this.attempts.get(address)
    if (!entry) {
      if (this.attempts.size >= 2000) throw httpError(429, "请求过于频繁，请稍后再试")
      this.attempts.set(address, (entry = { count: 0, until: now + 60000 }))
    }
    if (++entry.count > 15) throw httpError(429, "登录请求过于频繁，请一分钟后重试")
  }

  createSession(body) {
    const adapter = this.getAdapter()
    if (!adapter?.active) throw httpError(503, "Tong 适配器尚未就绪或已禁用")
    const mode = body.mode ?? (body.password !== undefined ? "password" : "qr")
    if (mode !== "qr" && mode !== "password")
      throw httpError(400, "登录方式无效，请使用 qr 或 password")

    let protocol
    if (body.protocol !== undefined && body.protocol !== "") {
      if (typeof body.protocol !== "string") throw httpError(400, "协议必须是字符串")
      try {
        resolveProtocol(body.protocol)
        protocol = body.protocol.trim()
      } catch (err) {
        throw httpError(400, err.message)
      }
    }

    let uin = ""
    let password
    let target = ""
    if (mode === "password") {
      uin = typeof body.uin === "string" || typeof body.uin === "number" ? String(body.uin).trim() : ""
      if (!/^[1-9][0-9]{3,9}$/.test(uin)) throw httpError(400, "QQ 号必须是 4～10 位有效数字")
      if (
        typeof body.password !== "string" ||
        !body.password ||
        body.password.includes("\0") ||
        Buffer.byteLength(body.password) > 256
      )
        throw httpError(400, "请输入 1～256 个 UTF-8 字节的 QQ 密码")
      password = body.password
      target = uin
    } else if (body.target !== undefined && body.target !== "") {
      if (typeof body.target !== "string") throw httpError(400, "目标账号必须是字符串")
      target = body.target.trim()
      if (target.length > 128 || /[\x00-\x1f\x7f]/.test(target))
        throw httpError(400, "目标 QQ 号或实例 ID 格式无效")
      if (/^[1-9][0-9]{3,9}$/.test(target)) uin = target
    }

    // 同一 QQ 或明确目标的新网页登录立即结束旧页面；实际登录互斥仍由适配器和后端复核。
    const replaced = [...this.sessions.values()].filter(item =>
      !terminalStates.has(item.state) && item.state !== "connecting-onebot" &&
      ((uin && item.uin === uin) || (target && item.target === target)),
    )
    for (const previous of replaced)
      this.cancelRecord(previous, "cancelled", "已由新的登录请求替换")

    this.sweep()
    // 终态记录保留给旧页面查看，容量不足时先回收它们。
    if (this.sessions.size >= this.settings.maxSessions) {
      const finished = [...this.sessions.values()].find(item => terminalStates.has(item.state))
      if (finished) this.sessions.delete(finished.id)
      else {
        const previous = [...this.sessions.values()].find(item => item.state !== "connecting-onebot" &&
          ((uin && item.uin === uin) || (target && item.target === target)))
        if (!previous) throw httpError(429, "网页登录会话已满，请稍后再试")
        this.cancelRecord(previous, "cancelled", "已由新的登录请求替换")
        this.sessions.delete(previous.id)
      }
    }

    const id = randomBytes(16).toString("hex")
    const secret = randomBytes(32).toString("base64url")
    const now = Date.now()
    const record = {
      id,
      key: `web:${id}`,
      tokenHash: digest(secret),
      mode,
      protocol: protocolLabel(protocol ?? adapter.config?.defaultProtocol ?? "Linux"),
      target,
      uin,
      nickname: "",
      state: "connecting",
      createdAt: now,
      expiresAt: now + this.settings.sessionTtlSeconds * 1000,
      qr: null,
      challenge: null,
      messages: [],
      clients: new Set(),
      inputBusy: false,
      task: null,
    }
    this.sessions.set(record.id, record)
    this.message(
      record,
      mode === "password" ? "正在连接 Tong.Bot 发起密码登录…" : "正在创建登录任务并获取二维码…",
    )
    record.task = this.runSession(record, { mode, protocol, target, uin, password })
    password = undefined
    return { record, secret }
  }

  async runSession(record, { mode, protocol, target, uin, password }) {
    let lastPhase = ""
    let lastChallengeKey = ""
    const hooks = {
      checkActive: () => {
        if (terminalStates.has(record.state)) throw new DOMException("登录已结束", "AbortError")
      },
      onState: async info => {
        if (terminalStates.has(record.state)) return
        if (info.uin) record.uin = String(info.uin)
        if (info.nickname) record.nickname = String(info.nickname)
        if (info.profile) record.protocol = protocolLabel(info.profile, record.protocol)
        if (info.phase === "connecting-onebot") {
          record.state = "connecting-onebot"
          record.challenge = null
          record.qr = null
          if (lastPhase !== "connecting-onebot")
            this.message(record, "QQ 已登录，正在配置并确认 OneBot 接入…")
          else this.push(record)
        } else if (info.phase === "waiting-confirm") {
          record.state = "waiting-confirm"
          if (lastPhase !== "waiting-confirm")
            this.message(record, "已扫码，请在手机 QQ 上确认登录")
          else this.push(record)
        } else if (info.phase === "authenticating") {
          if (!record.challenge && !record.qr) record.state = "connecting"
          this.push(record)
        }
        lastPhase = info.phase
      },
      onQr: async info => {
        if (terminalStates.has(record.state)) return
        if (!info) {
          if (record.qr) {
            record.qr = null
            this.push(record)
          }
          return
        }
        const firstQr = !record.qr
        record.qr = {
          dataUrl: `data:image/png;base64,${info.buffer.toString("base64")}`,
          hash: info.hash,
          updatedAt: Date.now(),
        }
        record.challenge = null
        record.state = ["waiting-for-confirmation", "waiting-for-confirm"].includes(info.state) ? "waiting-confirm" : "waiting-qr"
        this.message(
          record,
          firstQr
            ? "已获取登录二维码，请使用手机 QQ 摄像头扫码登录"
            : "二维码已刷新，请使用最新二维码扫码登录",
        )
      },
      onChallenge: async info => {
        if (terminalStates.has(record.state)) return
        if (!info) {
          if (record.challenge) {
            record.challenge = null
            if (record.state === "waiting-verification") record.state = "connecting"
            this.push(record)
          }
          return
        }
        const adapter = this.getAdapter()
        const formatted = await formatWebChallenge(info.challenge, {
          uin: info.uin || record.uin,
          auto: info.auto,
          pageBase: adapter?.config?.captchaPageBase,
          fallbackError: info.fallbackError,
        })
        if (terminalStates.has(record.state)) return
        record.challenge = formatted
        record.qr = null
        record.state = "waiting-verification"
        const key = `${formatted.id}:${formatted.kind}:${formatted.auto ? "auto" : "manual"}`
        if (key !== lastChallengeKey) {
          lastChallengeKey = key
          const hint = challengeLabels[formatted.kind] || "请按提示完成安全验证"
          this.message(
            record,
            formatted.fallbackError
              ? `自动获取 Ticket 失败（${formatted.fallbackError}），已切换为手动验证`
              : hint,
          )
        } else {
          this.push(record)
        }
      },
    }

    const send = message => {
      if (terminalStates.has(record.state)) return
      if (typeof message === "string" && message.startsWith("登录成功")) {
        this.message(record, message)
      }
    }

    try {
      const row = await this.runAction(adapter =>
        adapter.login(
          {
            target,
            protocol,
            ...(mode === "password" ? { uin, password } : {}),
            key: record.key,
            requesterId: uin || "Web",
            hooks,
            stopOnCancel: true,
            scan: mode === "qr",
          },
          send,
        ),
      )
      password = undefined
      if (terminalStates.has(record.state)) return
      if (row?.uin) record.uin = String(row.uin)
      if (row?.nickname) record.nickname = String(row.nickname)
      if (row?.profile) record.protocol = protocolLabel(row.profile, record.protocol)
      if (!record.messages.some(item => item.text.startsWith("登录成功")))
        this.message(record, "登录成功，QQ 账号已上线，OneBot 会自动连接")
      this.finish(record, "online")
    } catch (err) {
      password = undefined
      if (terminalStates.has(record.state)) return
      const cancelled = err?.name === "AbortError"
      this.message(record, cancelled ? err.message || "登录任务已中止" : translateStatus(err))
      this.finish(record, cancelled ? "cancelled" : "failed")
    }
  }

  snapshot(record) {
    return {
      id: record.id,
      mode: record.mode,
      protocol: record.protocol,
      uin: record.uin,
      nickname: record.nickname,
      state: record.state,
      createdAt: record.createdAt,
      expiresAt: record.expiresAt,
      qr: record.qr,
      challenge: record.challenge,
      messages: record.messages,
    }
  }

  message(record, value) {
    if (terminalStates.has(record.state)) return
    record.messages.push({
      text: String(value).slice(0, 4096),
      at: Date.now(),
    })
    if (record.messages.length > 50) record.messages.shift()
    this.push(record)
  }

  events(record, res) {
    // 每个会话最多两个订阅（允许页面刷新时短暂重叠）。
    if (record.clients.size >= 2) record.clients.values().next().value.end()
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    })
    res.socket?.setTimeout(0)
    record.clients.add(res)
    const heartbeat = setInterval(() => {
      if (!res.write(": heartbeat\n\n")) res.end()
    }, 15000)
    heartbeat.unref?.()
    res.once("close", () => {
      clearInterval(heartbeat)
      record.clients.delete(res)
    })
    this.writeSnapshot(record, res)
    if (terminalStates.has(record.state)) res.end()
  }

  writeSnapshot(record, res) {
    if (
      !res.destroyed &&
      !res.writableEnded &&
      !res.write(`event: snapshot\ndata: ${JSON.stringify(this.snapshot(record))}\n\n`)
    )
      res.end()
  }

  push(record) {
    for (const res of record.clients) this.writeSnapshot(record, res)
  }

  finish(record, state) {
    if (terminalStates.has(record.state)) return
    record.state = state
    record.challenge = null
    record.qr = null
    this.push(record)
    for (const res of record.clients) res.end()
  }

  cancelRecord(record, state, message) {
    if (terminalStates.has(record.state) || record.state === "connecting-onebot") return
    this.message(record, message)
    this.finish(record, state)
    const adapter = this.getAdapter()
    void adapter?.cancelSession?.(record.key, message)?.catch?.(() => {})
  }

  sweep() {
    const now = Date.now()
    for (const [id, record] of this.sessions) {
      if (record.expiresAt > now || record.state === "connecting-onebot") continue
      if (!terminalStates.has(record.state))
        this.cancelRecord(record, "expired", "登录会话已超时，请重新发起登录")
      this.sessions.delete(id)
    }
  }
}
