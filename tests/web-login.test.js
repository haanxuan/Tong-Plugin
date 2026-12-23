import test from "node:test"
import assert from "node:assert/strict"
import http from "node:http"
import net from "node:net"
import { EventEmitter } from "node:events"
import { setTimeout as delay } from "node:timers/promises"
import TongAdapter from "../adapter/index.js"
import { profiles, validateConfig, validateWebLoginConfig } from "../core/config.js"
import TongRuntime from "../core/runtime.js"
import TongWebLoginServer from "../core/web-login.js"

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aF2kAAAAASUVORK5CYII=",
  "base64",
)
const png2 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
)

async function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address()
      server.close(err => (err ? reject(err) : resolve(port)))
    })
  })
}

async function until(condition, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("等待条件超时")
    await delay(15)
  }
}

function makeHost() {
  const bot = new EventEmitter()
  Object.assign(bot, {
    adapter: [],
    uin: [],
    logs: [],
    makeLog(level, message) {
      this.logs.push({ level, message })
    },
  })
  return bot
}

const registeredBot = uin => ({
  adapter: { name: "OneBotv11" },
  info: { user_id: uin },
  ws: { readyState: 1 },
})

async function createMockTong(t) {
  const state = {
    instances: [],
    connections: [],
    connected: true,
    creates: 0,
    attempts: 0,
    starts: 0,
    stops: 0,
    deletes: 0,
    qrBuffer: png,
    challenge: null,
    verifyAnswers: [],
    passwordStarts: 0,
    onVerify() {},
  }
  const server = http.createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : undefined
    const url = new URL(req.url, `http://${req.headers.host}`)
    const pathname = url.pathname.replace(/^\/admin\/api/, "")
    const attemptId = url.searchParams.get("loginAttemptId")
    const json = (value, status = 200) => {
      res.writeHead(status, { "content-type": "application/json" })
      res.end(JSON.stringify(value))
    }
    if (pathname === "/auth/login") {
      res.setHeader("set-cookie", "tong_admin=session-1; HttpOnly; Path=/admin")
      return json({ csrf: "csrf-1" })
    }
    if (pathname === "/instances" && req.method === "GET") return json(state.instances)
    if (pathname === "/instances" && req.method === "POST") {
      state.creates++
      const row = {
        id: `inst-${state.creates}`,
        pendingLogin: true,
        displayName: body.displayName,
        profile: body.profile,
        uin: 0,
        nickname: "",
        online: false,
        connected: false,
        hasTickets: false,
        state: "stopped",
        error: null,
      }
      state.instances.push(row)
      return json({ ...row, cleanupId: `cleanup-${row.id}` }, 201)
    }
    const instMatch = /^\/instances\/([^/]+)(?:\/(.+))?$/.exec(pathname)
    if (instMatch) {
      const row = state.instances.find(item => item.id === instMatch[1])
      if (!row) return json({ error: { code: "ACCOUNT_NOT_FOUND" } }, 404)
      const action = instMatch[2]
      if (!["start", "password-login"].includes(action) && attemptId !== (row.loginAttemptId || `cleanup-${row.id}`))
        return json({ error: { code: "LOGIN_ATTEMPT_CHANGED" } }, 409)
      if (!action && req.method === "DELETE") {
        state.deletes++
        state.instances = state.instances.filter(item => item.id !== row.id)
        res.writeHead(204)
        return res.end()
      }
      if (action === "start" && req.method === "POST") {
        state.starts++
        row.loginAttemptId = `attempt-${++state.attempts}`
        row.connected = true
        row.state = "waiting-for-scan"
        return json(row)
      }
      if (action === "stop" && req.method === "POST") {
        state.stops++
        row.connected = false
        row.online = false
        row.state = "stopped"
        return json(row)
      }
      if (action === "qr" && req.method === "GET") {
        if (!state.qrBuffer) {
          res.writeHead(202)
          return res.end()
        }
        res.writeHead(200, { "content-type": "image/png" })
        return res.end(state.qrBuffer)
      }
      if (action === "password-login" && req.method === "POST") {
        state.passwordStarts++
        row.uin = Number(body.uin)
        row.loginAttemptId = `attempt-${++state.attempts}`
        row.connected = true
        row.state = state.challenge ? "waiting-for-verification" : "authenticating"
        return json({ ...row, loginAttemptId: row.loginAttemptId })
      }
      if (action === "verification" && req.method === "GET") {
        return json({ challenge: state.challenge })
      }
      if (action === "verification" && req.method === "POST") {
        state.verifyAnswers.push(body)
        state.onVerify(body, row)
        return json({ ok: true })
      }
    }
    if (pathname === "/onebot/connections" && req.method === "GET") return json(state.connections)
    if (pathname === "/onebot/connections" && req.method === "POST") {
      const conn = {
        id: "conn-1",
        revision: 1,
        ...body,
        hasAccessToken: Boolean(body.accessToken),
        status: {
          connected: state.connected, state: state.connected ? "connected" : "reconnecting",
          accounts: state.instances.map(row => ({ instanceId: row.id, uin: row.uin, connected: state.connected })),
        },
      }
      delete conn.accessToken
      state.connections.push(conn)
      return json(conn, 201)
    }
    return json({ error: { code: "NOT_FOUND" } }, 404)
  })
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  return { state, baseUrl: `http://127.0.0.1:${server.address().port}` }
}

async function readSseSnapshots(url, token, predicate) {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 5000)
  const snapshots = []
  try {
    const res = await fetch(url, {
      headers: { Accept: "text/event-stream", Authorization: `Bearer ${token}` },
      signal: controller.signal,
    })
    assert.equal(res.status, 200)
    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ""
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let idx
      while ((idx = buffer.search(/\r?\n\r?\n/)) >= 0) {
        const frame = buffer.slice(0, idx)
        buffer = buffer.slice(idx + (buffer[idx] === "\r" ? 4 : 2))
        const dataLine = frame
          .split(/\r?\n/)
          .filter(line => line.startsWith("data:"))
          .map(line => line.slice(5).replace(/^ /, ""))
          .join("\n")
        if (dataLine) {
          const snap = JSON.parse(dataLine)
          snapshots.push(snap)
          if (predicate?.(snap, snapshots)) {
            controller.abort()
            return snapshots
          }
        }
      }
    }
    return snapshots
  } catch (err) {
    if (err.name === "AbortError" && snapshots.length) return snapshots
    throw err
  } finally {
    clearTimeout(timeout)
  }
}

test("webLogin 独立监听地址、端口与安全配置校验及规范化", () => {
  const defaults = validateConfig({})
  assert.deepEqual(defaults.webLogin, {
    enabled: false,
    host: "127.0.0.1",
    port: 8087,
    accessToken: "",
    allowedOrigins: [],
    sessionTtlSeconds: 900,
    maxSessions: 20,
  })

  const custom = validateWebLoginConfig({
    enabled: true,
    host: " [::1] ",
    port: 18082,
    accessToken: "Secret_Token!123",
    allowedOrigins: ["https://Login.Example.com/", "https://login.example.com", "*"],
    sessionTtlSeconds: 300,
    maxSessions: 10,
  })
  assert.equal(custom.host, "::1")
  assert.equal(custom.port, 18082)
  assert.deepEqual(custom.allowedOrigins, ["https://login.example.com", "*"])

  for (const [input, pattern] of [
    ["not-object", /webLogin 必须是对象/],
    [{ enabled: "true" }, /enabled/],
    [{ host: "" }, /host/],
    [{ host: "127.0.0.1:8082" }, /host/],
    [{ host: "http://127.0.0.1" }, /host/],
    [{ port: 0 }, /port/],
    [{ port: 65536 }, /port/],
    [{ port: 8082.5 }, /port/],
    [{ accessToken: "has space" }, /accessToken/],
    [{ allowedOrigins: ["https://example.com/path"] }, /allowedOrigins/],
    [{ allowedOrigins: ["ftp://example.com"] }, /allowedOrigins/],
    [{ sessionTtlSeconds: 30 }, /sessionTtlSeconds/],
    [{ maxSessions: 0 }, /maxSessions/],
  ])
    assert.throws(() => validateWebLoginConfig(input), pattern)
})

test("独立端口托管内置网页前端、安全响应头与路径越界防护", async t => {
  const { baseUrl } = await createMockTong(t)
  const host = makeHost()
  const config = validateConfig({
    baseUrl,
    username: "admin",
    password: "secret",
    defaultProtocol: "Mac",
    webLogin: { enabled: true, host: "127.0.0.1", port: 8082, accessToken: "web-secret" },
  })
  const adapter = new TongAdapter(config, host)
  adapter.runSync = async () => {}
  adapter.load()
  t.after(() => adapter.close())

  const web = new TongWebLoginServer(adapter, config.webLogin)
  await web.start(0)
  t.after(() => web.stop())

  const page = await fetch(`${web.address.url}/`)
  assert.equal(page.status, 200)
  assert.match(page.headers.get("content-type"), /text\/html/)
  assert.equal(page.headers.get("x-frame-options"), "DENY")
  assert.equal(page.headers.get("x-content-type-options"), "nosniff")
  assert.match(page.headers.get("content-security-policy"), /default-src 'self'/)
  assert.match(await page.text(), /Tong 网页登录/)

  for (const asset of ["/styles.css", "/app.js", "/config.js"]) {
    const res = await fetch(`${web.address.url}${asset}`)
    assert.equal(res.status, 200)
  }

  const traversal = await fetch(`${web.address.url}/../package.json`)
  assert.equal(traversal.status, 404)
  const methodNotAllowed = await fetch(`${web.address.url}/`, { method: "POST" })
  assert.equal(methodNotAllowed.status, 405)

  const health = await (await fetch(`${web.address.url}/api/health`)).json()
  assert.deepEqual(health, {
    ok: true,
    version: 1,
    ready: true,
    defaultProtocol: "Mac",
    protocols: ["Linux", "Mac"],
    requiresAccessToken: true,
    captchaAuto: true,
  })
})

test("访问口令校验、CORS 白名单与会话密钥隔离生效", async t => {
  const { baseUrl } = await createMockTong(t)
  const host = makeHost()
  const config = validateConfig({
    baseUrl,
    username: "admin",
    password: "secret",
    pollIntervalMs: 100,
    webLogin: {
      enabled: true,
      host: "127.0.0.1",
      port: 8082,
      accessToken: "pass-123",
      allowedOrigins: ["https://login.example.com"],
    },
  })
  const adapter = new TongAdapter(config, host)
  adapter.runSync = async () => {}
  adapter.load()
  t.after(() => adapter.close())

  const web = new TongWebLoginServer(adapter, config.webLogin)
  await web.start(0)
  t.after(() => web.stop())

  // 拒绝不在白名单中的跨域来源与 null 来源
  const blocked = await fetch(`${web.address.url}/api/health`, {
    headers: { Origin: "https://evil.example.com" },
  })
  assert.equal(blocked.status, 403)
  const nullOrigin = await fetch(`${web.address.url}/api/health`, {
    headers: { Origin: "null" },
  })
  assert.equal(nullOrigin.status, 403)

  // 允许白名单中的跨域预检请求
  const preflight = await fetch(`${web.address.url}/api/sessions`, {
    method: "OPTIONS",
    headers: { Origin: "https://login.example.com" },
  })
  assert.equal(preflight.status, 204)
  assert.equal(preflight.headers.get("access-control-allow-origin"), "https://login.example.com")

  // 缺少或错误口令返回 401
  const noAuth = await fetch(`${web.address.url}/api/sessions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ mode: "qr" }),
  })
  assert.equal(noAuth.status, 401)

  // 正确口令可创建会话，但使用错误会话密钥读取返回 401
  const created = await fetch(`${web.address.url}/api/sessions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer pass-123",
    },
    body: JSON.stringify({ mode: "qr" }),
  })
  assert.equal(created.status, 201)
  const session = await created.json()

  const wrongSessionToken = await fetch(`${web.address.url}/api/sessions/${session.id}`, {
    headers: { Authorization: "Bearer wrong-token" },
  })
  assert.equal(wrongSessionToken.status, 401)

  const cancelled = await fetch(`${web.address.url}/api/sessions/${session.id}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${session.sessionToken}` },
  })
  assert.equal(cancelled.status, 200)
  assert.equal((await cancelled.json()).state, "cancelled")
})

test("网页扫码登录通过 SSE 推送二维码和 QQ 上线，OneBot 未连接也返回成功", async t => {
  const { state, baseUrl } = await createMockTong(t)
  state.connected = false
  const host = makeHost()
  const config = validateConfig({
    baseUrl,
    username: "admin",
    password: "secret",
    pollIntervalMs: 100,
    webLogin: { enabled: true, host: "127.0.0.1", port: 8082 },
  })
  const adapter = new TongAdapter(config, host)
  adapter.runSync = async () => {}
  adapter.load()
  t.after(() => adapter.close())

  const web = new TongWebLoginServer(adapter, config.webLogin)
  await web.start(0)
  t.after(() => web.stop())

  const created = await (
    await fetch(`${web.address.url}/api/sessions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "qr", protocol: "Mac" }),
    })
  ).json()
  assert.equal(created.mode, "qr")
  assert.equal(created.protocol, "Mac")

  const streamPromise = readSseSnapshots(
    `${web.address.url}/api/sessions/${created.id}/events`,
    created.sessionToken,
    snap => snap.state === "online",
  )

  await until(() => state.instances.length === 1 && state.starts === 1)
  assert.equal(state.instances[0].profile, profiles.Mac)
  await until(() => web.sessions.get(created.id)?.state === "waiting-qr")
  const firstHash = web.sessions.get(created.id).qr.hash

  // 刷新二维码并进入确认中
  state.qrBuffer = png2
  state.instances[0].state = "waiting-for-confirm"
  await until(() => web.sessions.get(created.id)?.qr?.hash !== firstHash)
  assert.equal(web.sessions.get(created.id).state, "waiting-confirm")

  // QQ 核心上线；云崽还没有注册，OneBot 仍在重连。
  state.instances[0].uin = 123456
  state.instances[0].nickname = "网页扫码测试"
  state.instances[0].online = true
  state.instances[0].state = "online"

  const snapshots = await streamPromise
  assert.ok(snapshots.some(item => item.state === "waiting-qr" && item.qr?.dataUrl?.startsWith("data:image/png;base64,")))
  assert.ok(snapshots.some(item => item.state === "waiting-confirm"))
  const final = snapshots.at(-1)
  assert.equal(final.state, "online")
  assert.equal(final.uin, "123456")
  assert.equal(final.nickname, "网页扫码测试")
  assert.equal(final.qr, null)
  assert.deepEqual(host.uin, [])
  assert.equal(state.connections.length, 1)
  assert.equal(state.connections[0].status.connected, false)
  assert.equal(state.deletes + state.stops, 0)
  assert.ok(final.messages.some(message => message.text.startsWith("登录成功")))
})

test("网页扫码登录取消后会停止并清理本次新建的未登录实例", async t => {
  const { state, baseUrl } = await createMockTong(t)
  const host = makeHost()
  const config = validateConfig({
    baseUrl,
    username: "admin",
    password: "secret",
    pollIntervalMs: 100,
    webLogin: { enabled: true, host: "127.0.0.1", port: 8082 },
  })
  const adapter = new TongAdapter(config, host)
  adapter.runSync = async () => {}
  adapter.load()
  t.after(() => adapter.close())

  const web = new TongWebLoginServer(adapter, config.webLogin)
  await web.start(0)
  t.after(() => web.stop())

  const created = await (
    await fetch(`${web.address.url}/api/sessions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "qr" }),
    })
  ).json()

  await until(() => web.sessions.get(created.id)?.state === "waiting-qr")
  const del = await fetch(`${web.address.url}/api/sessions/${created.id}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${created.sessionToken}` },
  })
  assert.equal(del.status, 200)
  await until(() => state.deletes === 1 && adapter.instanceLocks.size === 0)
  assert.equal(state.stops, 1)
  assert.equal(state.instances.length, 0)
})

test("网页密码登录支持滑块手动提交、设备选择、手机扫码及短信验证码全流程", async t => {
  const { state, baseUrl } = await createMockTong(t)
  const host = makeHost()
  const config = validateConfig({
    baseUrl,
    username: "admin",
    password: "secret",
    pollIntervalMs: 100,
    captchaAuto: false,
    webLogin: { enabled: true, host: "127.0.0.1", port: 8082 },
  })
  const adapter = new TongAdapter(config, host)
  adapter.runSync = async () => {}
  adapter.load()
  t.after(() => adapter.close())

  const web = new TongWebLoginServer(adapter, config.webLogin)
  await web.start(0)
  t.after(() => web.stop())

  state.challenge = {
    id: "c-1",
    kind: "captcha",
    url: "https://ti.qq.com/safe/tools/captcha/sms-verify-login?aid=1&uin=123456",
    expiresAt: Date.now() + 60000,
  }
  state.onVerify = (body, row) => {
    if (body.id === "c-1") {
      state.challenge = {
        id: "c-2",
        kind: "phone",
        url: "https://accounts.qq.com/safe/verify?sig=test-sig",
        device: true,
        expiresAt: Date.now() + 60000,
      }
      return
    }
    if (body.id === "c-2") {
      state.challenge = {
        id: "c-3",
        kind: "sms",
        phoneNum: "138****0000",
        resendAt: Date.now() + 30000,
        expiresAt: Date.now() + 60000,
      }
      return
    }
    if (body.id === "c-3") {
      state.challenge = null
      row.online = true
      row.nickname = "密码登录用户"
      row.state = "online"
      host[123456] = registeredBot(123456)
      host.uin.push(123456)
    }
  }

  const created = await (
    await fetch(`${web.address.url}/api/sessions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "password", uin: "123456", password: "pwd 123" }),
    })
  ).json()

  // 下面继续验证当前网页会话的完整多步流程。重复登录替换由独立回归覆盖。
  await until(() => web.sessions.get(created.id)?.challenge?.id === "c-1")
  const snap1 = await (
    await fetch(`${web.address.url}/api/sessions/${created.id}`, {
      headers: { Authorization: `Bearer ${created.sessionToken}` },
    })
  ).json()
  assert.equal(snap1.challenge.kind, "captcha")
  assert.equal(snap1.challenge.auto, false)

  // 无效输入返回 400 且不终止登录
  const badInput = await fetch(`${web.address.url}/api/sessions/${created.id}/input`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${created.sessionToken}`,
    },
    body: JSON.stringify({ text: "invalid" }),
  })
  assert.equal(badInput.status, 400)

  const ok1 = await fetch(`${web.address.url}/api/sessions/${created.id}/input`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${created.sessionToken}`,
    },
    body: JSON.stringify({ text: "valid-ticket @rand" }),
  })
  assert.equal(ok1.status, 200)

  // Step 2: 手机 QQ 扫码验证（自动生成本地 PNG 二维码）
  await until(() => web.sessions.get(created.id)?.challenge?.id === "c-2")
  assert.match(web.sessions.get(created.id).challenge.qrDataUrl, /^data:image\/png;base64,/)
  const ok2 = await fetch(`${web.address.url}/api/sessions/${created.id}/input`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${created.sessionToken}`,
    },
    body: JSON.stringify({ text: "继续" }),
  })
  assert.equal(ok2.status, 200)

  // Step 3: 6 位短信验证码（保留前导零）
  await until(() => web.sessions.get(created.id)?.challenge?.id === "c-3")
  const ok3 = await fetch(`${web.address.url}/api/sessions/${created.id}/input`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${created.sessionToken}`,
    },
    body: JSON.stringify({ text: "012345" }),
  })
  assert.equal(ok3.status, 200)

  await until(() => web.sessions.get(created.id)?.state === "online")
  assert.deepEqual(state.verifyAnswers, [
    { id: "c-1", answer: { kind: "captcha", ticket: "valid-ticket", randstr: "@rand" } },
    { id: "c-2", answer: { kind: "continue" } },
    { id: "c-3", answer: { kind: "sms", code: "012345" } },
  ])
})

test("网页同 QQ 新会话替换未完成旧会话", async t => {
  const { state, baseUrl } = await createMockTong(t)
  const host = makeHost()
  const config = validateConfig({
    baseUrl,
    username: "admin",
    password: "secret",
    pollIntervalMs: 100,
    loginTimeoutSeconds: 5,
    webLogin: { enabled: true, host: "127.0.0.1", port: 8082 },
  })
  const adapter = new TongAdapter(config, host)
  adapter.runSync = async () => {}
  adapter.load()
  t.after(() => adapter.close())
  const web = new TongWebLoginServer(adapter, config.webLogin)
  await web.start(0)
  t.after(() => web.stop())

  const create = body =>
    fetch(`${web.address.url}/api/sessions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    })
  const firstResponse = await create({ mode: "password", uin: "123456", password: "first" })
  const first = await firstResponse.json()
  await until(() => state.passwordStarts === 1)
  const secondResponse = await create({ mode: "password", uin: "123456", password: "second" })
  assert.equal(secondResponse.status, 201)
  const second = await secondResponse.json()
  await until(() => web.sessions.get(first.id)?.state === "cancelled")
  assert.equal(web.sessions.has(second.id), true)
  assert.match(web.sessions.get(first.id).messages.at(-1).text, /新的登录请求替换/)
})

test("TongRuntime 支持按独立监听地址端口启动、热更新切换端口、端口冲突容错与卸载释放", async t => {
  t.mock.method(TongAdapter.prototype, "runSync", async () => {})
  const port1 = await freePort()
  const port2 = await freePort()
  const host = makeHost()
  const baseConfig = validateConfig({
    webLogin: { enabled: true, host: "127.0.0.1", port: port1 },
  })
  const runtime = new TongRuntime(baseConfig, host, {})
  runtime.start(true)
  t.after(() => runtime.close())

  await until(() => runtime.webLogin?.address?.port === port1)
  const h1 = await fetch(`http://127.0.0.1:${port1}/api/health`)
  assert.equal(h1.status, 200)

  // 更新无关配置时复用已有监听服务，不中断端口
  const originalServer = runtime.webLogin
  await runtime.update({ ...baseConfig, permission: "admin" })
  assert.equal(runtime.webLogin, originalServer)

  // 热更新切换到新独立端口，旧端口释放、新端口就绪
  await runtime.update({
    ...baseConfig,
    permission: "admin",
    webLogin: { ...baseConfig.webLogin, port: port2 },
  })
  assert.equal(runtime.webLogin?.address?.port, port2)
  await assert.rejects(fetch(`http://127.0.0.1:${port1}/api/health`))
  const h2 = await fetch(`http://127.0.0.1:${port2}/api/health`)
  assert.equal(h2.status, 200)

  // 端口被占用时记录错误日志，不导致 TongRuntime 或适配器崩溃
  const blocker = net.createServer()
  await new Promise(resolve => blocker.listen(port1, "127.0.0.1", resolve))
  t.after(() => new Promise(resolve => blocker.close(resolve)))
  await runtime.update({
    ...baseConfig,
    webLogin: { ...baseConfig.webLogin, port: port1 },
  })
  assert.equal(runtime.webLogin, null)
  assert.equal(runtime.adapter.active, true)
  assert.ok(host.logs.some(row => row.level === "error" && row.message.includes("网页登录服务启动失败")))

  // 恢复到空闲端口后可再次启动，卸载后彻底释放
  await runtime.update({
    ...baseConfig,
    webLogin: { ...baseConfig.webLogin, port: port2 },
  })
  assert.equal(runtime.webLogin?.address?.port, port2)
  await runtime.close()
  assert.equal(runtime.webLogin, null)
  await assert.rejects(fetch(`http://127.0.0.1:${port2}/api/health`))
})

test("网页密码登录支持滑块自动获取 Ticket 并自动继续上线", async t => {
  const { state, baseUrl } = await createMockTong(t)
  const host = makeHost()
  let ticketCalls = 0
  const ticketServer = http.createServer((req, res) => {
    ticketCalls++
    res.writeHead(200, { "content-type": "application/json" })
    if (ticketCalls === 1) return res.end(JSON.stringify({ status: "0" }))
    res.end(JSON.stringify({ status: "0", ticket: "auto-ticket", randstr: "@auto" }))
  })
  await new Promise(resolve => ticketServer.listen(0, "127.0.0.1", resolve))
  t.after(() => new Promise(resolve => ticketServer.close(resolve)))

  const config = validateConfig({
    baseUrl,
    username: "admin",
    password: "secret",
    pollIntervalMs: 100,
    captchaAuto: true,
    captchaApiUrl: `http://127.0.0.1:${ticketServer.address().port}/`,
    webLogin: { enabled: true, host: "127.0.0.1", port: 8082 },
  })
  const adapter = new TongAdapter(config, host)
  adapter.runSync = async () => {}
  adapter.load()
  t.after(() => adapter.close())

  const web = new TongWebLoginServer(adapter, config.webLogin)
  await web.start(0)
  t.after(() => web.stop())

  state.challenge = {
    id: "c-auto",
    kind: "captcha",
    url: "https://ti.qq.com/safe/tools/captcha/sms-verify-login?aid=1&uin=654321",
    expiresAt: Date.now() + 60000,
  }
  state.onVerify = (body, row) => {
    assert.deepEqual(body, {
      id: "c-auto",
      answer: { kind: "captcha", ticket: "auto-ticket", randstr: "@auto" },
    })
    state.challenge = null
    row.online = true
    row.nickname = "自动滑块用户"
    row.state = "online"
    host[654321] = registeredBot(654321)
    host.uin.push(654321)
  }

  const created = await (
    await fetch(`${web.address.url}/api/sessions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "password", uin: "654321", password: "secret" }),
    })
  ).json()

  const snapshots = await readSseSnapshots(
    `${web.address.url}/api/sessions/${created.id}/events`,
    created.sessionToken,
    snap => snap.state === "online",
  )
  assert.ok(snapshots.some(item => item.challenge?.kind === "captcha" && item.challenge?.auto === true))
  assert.equal(snapshots.at(-1).state, "online")
  assert.equal(snapshots.at(-1).nickname, "自动滑块用户")
})
