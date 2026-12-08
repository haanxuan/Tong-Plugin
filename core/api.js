export class TongApiError extends Error {
  constructor(message, status, code, response) {
    super(message)
    this.name = "TongApiError"
    this.status = status
    this.code = code
    this.response = response
  }
}

function apiError(body, status) {
  const detail = body?.error ?? body
  const code = typeof detail === "string" ? detail : detail?.code
  return new TongApiError(detail?.message || code || `Tong API HTTP ${status}`, status, code, body)
}

// 独立于云崽运行时，便于使用真实管理服务或模拟服务验证。
export default class TongApi {
  constructor(config, fetchImpl = globalThis.fetch) {
    this.config = config
    this.fetch = fetchImpl
    this.baseUrl = config.baseUrl.replace(/\/+$/, "") + "/admin/api"
    this.origin = new URL(config.baseUrl).origin
    this.cookie = ""
    this.csrf = ""
    this.controller = new AbortController()
    this.loginPromise = null
    this.nextLoginAt = 0
  }

  async login() {
    if (this.loginPromise) return this.loginPromise
    if (Date.now() < this.nextLoginAt)
      throw new Error("Tong 管理认证失败，请检查账号密码；稍后会自动重试")
    this.loginPromise = (async () => {
      if (!this.config.username || !this.config.password)
        throw new Error("请先在 config/Tong.yaml 配置 Tong.Bot 管理账号和密码")
      const response = await this.raw("/auth/login", {
        method: "POST",
        body: { username: this.config.username, password: this.config.password },
      })
      const body = await response.json()
      const cookies = response.headers.getSetCookie?.() ?? [
        response.headers.get("set-cookie") ?? "",
      ]
      const cookie = cookies
        .map(value => value.split(";", 1)[0])
        .find(value => value.startsWith("tong_admin="))
      if (!cookie || !body.csrf) throw new Error("Tong 管理认证响应缺少 Cookie 或 CSRF")
      this.cookie = cookie
      this.csrf = body.csrf
      this.nextLoginAt = 0
    })()
      .catch(err => {
        this.nextLoginAt = Date.now() + 60000
        throw err
      })
      .finally(() => {
        this.loginPromise = null
      })
    return this.loginPromise
  }

  async raw(endpoint, { method = "GET", body, signal, stream = false } = {}) {
    const headers = {
      Accept: stream ? "text/event-stream" : "application/json",
      Origin: this.origin,
    }
    if (this.cookie) headers.Cookie = this.cookie
    if (method !== "GET" && method !== "HEAD") {
      headers["X-Tong-Admin"] = "1"
      if (this.csrf) headers["X-CSRF-Token"] = this.csrf
    }
    if (body !== undefined) headers["Content-Type"] = "application/json"
    const signals = [this.controller.signal, signal].filter(Boolean)
    if (!stream) signals.push(AbortSignal.timeout(this.config.requestTimeoutMs))
    const response = await this.fetch(this.baseUrl + endpoint, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.any(signals),
      redirect: "error",
    })
    if (!response.ok) {
      const detail = await response.json().catch(() => null)
      throw apiError(detail, response.status)
    }
    return response
  }

  async request(endpoint, options = {}) {
    if (!this.cookie) await this.login()
    const cookie = this.cookie
    try {
      return await this.raw(endpoint, options)
    } catch (err) {
      // 仅在鉴权中间件拒绝、业务尚未执行时重试；超时和业务失败绝不重发。
      if (err.status !== 401 && !(err.status === 403 && err.code === "ADMIN_CSRF_REJECTED"))
        throw err
      if (this.cookie === cookie) {
        this.cookie = ""
        this.csrf = ""
      }
      if (!this.cookie) await this.login()
      return this.raw(endpoint, options)
    }
  }

  async json(endpoint, options) {
    const response = await this.request(endpoint, options)
    if (response.status === 204) return undefined
    const text = await response.text()
    return text ? JSON.parse(text) : undefined
  }

  instances(options) {
    return this.json("/instances", options)
  }
  instancePath(id, suffix = "") {
    return `/instances/${encodeURIComponent(id)}${suffix}`
  }
  create(displayName, profile, signal) {
    return this.json("/instances", { method: "POST", body: { displayName, profile }, signal })
  }
  deleteInstance(id, signal) {
    return this.json(this.instancePath(id), { method: "DELETE", signal })
  }
  command(id, command, signal) {
    if (!["start", "stop", "logout"].includes(command)) throw new Error("Tong 实例操作无效")
    return this.json(this.instancePath(id, `/${command}`), { method: "POST", signal })
  }
  async qr(id, signal) {
    const response = await this.request(this.instancePath(id, "/qr"), { signal })
    if (response.status === 202 || response.status === 204) {
      await response.body?.cancel()
      return null
    }
    if (!response.headers.get("content-type")?.toLowerCase().startsWith("image/png"))
      throw new Error("Tong 二维码响应不是 PNG 图片")
    return Buffer.from(await response.arrayBuffer())
  }
  connections(options) {
    return this.json("/onebot/connections", options)
  }
  createConnection(body, signal) {
    return this.json("/onebot/connections", { method: "POST", body, signal })
  }
  updateConnection(id, body, signal) {
    return this.json(`/onebot/connections/${encodeURIComponent(id)}`, {
      method: "PUT",
      body,
      signal,
    })
  }
  deleteConnection(id, revision, signal) {
    return this.json(`/onebot/connections/${encodeURIComponent(id)}`, {
      method: "DELETE",
      body: { revision },
      signal,
    })
  }

  close() {
    this.controller.abort()
    this.cookie = ""
    this.csrf = ""
  }
}
