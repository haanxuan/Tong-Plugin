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
  constructor(config, fetchImpl = globalThis.fetch, service) {
    this.service = service
    this.config = config
    this.fetch = fetchImpl
    this.baseUrl = config.baseUrl.replace(/\/+$/, "") + "/admin/api"
    this.origin = new URL(config.baseUrl).origin
    this.cookie = ""
    this.csrf = ""
    this.controller = new AbortController()
    this.loginPromise = null
    this.nextLoginAt = 0
    this.reads = new Map()
  }

  get available() {
    return !this.config.localService || Boolean(this.service?.ready)
  }

  checkService() {
    if (!this.available) throw new Error("本机 Tong.Bot 尚未就绪，请检查 #Tong服务状态")
  }

  async login() {
    this.controller.signal.throwIfAborted()
    this.checkService()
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
      this.controller.signal.throwIfAborted()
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
    this.controller.signal.throwIfAborted()
    signal?.throwIfAborted()
    this.checkService()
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
    this.controller.signal.throwIfAborted()
    options.signal?.throwIfAborted()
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
    const write = !["GET", "HEAD"].includes(options?.method ?? "GET")
    if (write) this.reads.clear()
    try {
      const response = await this.request(endpoint, options)
      if (response.status === 204) return undefined
      const text = await response.text()
      return text ? JSON.parse(text) : undefined
    } finally {
      // 写入前后的读快照不能被后续调用复用，即使旧请求尚未结束。
      if (write) this.reads.clear()
    }
  }

  read(endpoint, options = {}) {
    if (options.signal?.aborted || this.controller.signal.aborted)
      return this.json(endpoint, options)
    if (
      options.body !== undefined ||
      options.stream ||
      (options.method !== undefined && options.method !== "GET")
    )
      return this.json(endpoint, options)
    let group = this.reads.get(endpoint)
    if (!group) this.reads.set(endpoint, (group = new Map()))
    // 不混用独立任务的取消信号；不缓存完成结果，下一轮始终获取新状态。
    const key = options.signal
    if (group.has(key)) return group.get(key)
    const task = this.json(endpoint, options).finally(() => {
      if (this.reads.get(endpoint) !== group) return
      if (group.get(key) === task) group.delete(key)
      if (!group.size) this.reads.delete(endpoint)
    })
    group.set(key, task)
    return task
  }

  instances(options) {
    return this.read("/instances", options)
  }
  instancePath(id, suffix = "", attemptId) {
    const guard = attemptId ? `?loginAttemptId=${encodeURIComponent(attemptId)}` : ""
    return `/instances/${encodeURIComponent(id)}${suffix}${guard}`
  }
  create(displayName, profile, signal) {
    return this.json("/instances", { method: "POST", body: { displayName, profile }, signal })
  }
  deleteInstance(id, signal, attemptId) {
    if (!attemptId) throw new Error("缺少登录任务编号或回收回执，已保留实例")
    return this.json(this.instancePath(id, "", attemptId), { method: "DELETE", signal })
  }
  command(id, command, signal, attemptId, expectedUin) {
    if (!["start", "renew-qr", "stop", "logout"].includes(command)) throw new Error("Tong 实例操作无效")
    const path = this.instancePath(id, `/${command}`, attemptId)
    const target = expectedUin && (command === "start" || command === "renew-qr")
      ? `?expectedUin=${encodeURIComponent(expectedUin)}`
      : ""
    return this.json(path + target, { method: "POST", signal })
  }
  passwordLogin(id, uin, password, signal) {
    return this.json(this.instancePath(id, "/password-login"), {
      method: "POST",
      body: { uin, password },
      signal,
    })
  }
  verification(id, signal, attemptId) {
    return this.read(this.instancePath(id, "/verification", attemptId), { signal })
  }
  verify(instanceId, id, answer, signal, attemptId) {
    return this.json(this.instancePath(instanceId, "/verification", attemptId), {
      method: "POST",
      body: { id, answer },
      signal,
    })
  }
  async qr(id, signal, attemptId) {
    const response = await this.request(this.instancePath(id, "/qr", attemptId), { signal })
    if (response.status === 202 || response.status === 204) {
      await response.body?.cancel()
      return null
    }
    if (!response.headers.get("content-type")?.toLowerCase().startsWith("image/png")) {
      await response.body?.cancel()
      throw new Error("Tong 二维码响应不是 PNG 图片")
    }
    return Buffer.from(await response.arrayBuffer())
  }
  connections(options) {
    return this.read("/onebot/connections", options)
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
    this.reads.clear()
  }
}
