import test from "node:test"
import assert from "node:assert/strict"
import http from "node:http"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { EventEmitter } from "node:events"
import { setTimeout as delay } from "node:timers/promises"
import TongApi from "../core/api.js"
import { defaults, profiles, validateConfig, resolveProtocol } from "../core/config.js"
import { ctx } from "../core/context.js"
import { connectionSettings, connectionStatus, nodeConnected } from "../core/onebot.js"
import TongAdapter, { loginInstanceName } from "../adapter/index.js"
import { loginRequest } from "../core/login.js"
import TongRuntime from "../core/runtime.js"

import { translateStatus } from "../core/errors.js"
import { parsePasswordLogin } from "../core/verification.js"
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aF2kAAAAASUVORK5CYII=",
  "base64",
)
const instance = overrides => ({
  id: "instance-1",
  displayName: "Test",
  profile: profiles.Linux,
  uin: 123456,
  nickname: "测试QQ",
  online: true,
  connected: true,
  state: "online",
  error: null,
  ...overrides,
})
const registeredBot = uin => ({
  adapter: { name: "OneBotv11" },
  info: { user_id: uin },
  ws: { readyState: 1 },
})

function host() {
  const bot = new EventEmitter()
  Object.assign(bot, {
    adapter: [],
    uin: [],
    logs: [],
    events: [],
    makeLog: (level, message) => bot.logs.push({ level, message }),
    em: (name, data) => bot.events.push({ name, data }),
  })
  return bot
}

async function fixture(t, overrides = {}) {
  const state = {
    instances: [],
    connections: [],
    requests: [],
    logins: 0,
    creates: 0,
    updates: 0,
    attempts: 0,
    starts: 0,
    cookie: "",
    expire: false,
    qrStatus: 200,
    connected: true,
    conflict: false,
    timeout: false,
    deletes: 0,
    connectionDeletes: 0,
    deleteFailure: false,
    startError: "",
    qrError: "QR_CANCELLED",
    passwordStarts: 0,
    stops: 0,
    passwordError: "",
    challenge: null,
    verifyError: "",
    onPassword() {},
    onVerify() {},
    onConnection() {},
  }
  const server = http.createServer(async (req, res) => {
    try {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : undefined
      const url = new URL(req.url, `http://${req.headers.host}`)
      const path = url.pathname.replace(/^\/admin\/api/, "")
      const attemptId = url.searchParams.get("loginAttemptId")
      state.requests.push({ path, method: req.method, body, attemptId, expectedUin: url.searchParams.get("expectedUin") })
      const json = (value, status = 200) => {
        res.writeHead(status, { "content-type": "application/json" })
        res.end(JSON.stringify(value))
      }
      if (req.method !== "GET") {
        assert.equal(req.headers.origin, `http://127.0.0.1:${server.address().port}`)
        assert.equal(req.headers["x-tong-admin"], "1")
      }
      if (path === "/auth/login") {
        assert.equal(body.username, "test-user")
        assert.equal(body.password, "test-password")
        state.logins++
        state.cookie = `tong_admin=session-${state.logins}`
        res.setHeader("set-cookie", `${state.cookie}; HttpOnly; Path=/admin`)
        return json({ csrf: `csrf-${state.logins}` })
      }
      if (state.expire) {
        state.cookie = "expired"
        state.expire = false
      }
      if (req.headers.cookie !== state.cookie)
        return json({ error: { code: "ADMIN_SESSION_REQUIRED" } }, 401)
      if (req.method !== "GET") assert.equal(req.headers["x-csrf-token"], `csrf-${state.logins}`)
      if (path === "/instances" && req.method === "GET") return json(state.instances)
      if (path === "/instances" && req.method === "POST") {
        state.creates++
        const row = instance({
          id: `instance-${state.creates}`,
          pendingLogin: true,
          hasTickets: false,
          displayName: body.displayName,
          profile: body.profile,
          uin: 0,
          nickname: "",
          online: false,
          connected: false,
          state: "stopped",
        })
        state.instances.push(row)
        return json({ ...row, cleanupId: `cleanup-${row.id}` })
      }
      if (path.startsWith("/instances/") && req.method === "DELETE") {
        if (state.deleteFailure) return json({ error: { code: "DELETE_FAILED" } }, 500)
        const id = decodeURIComponent(path.slice("/instances/".length))
        const index = state.instances.findIndex(row => row.id === id)
        if (index < 0) return json({ error: { code: "ACCOUNT_NOT_FOUND" } }, 404)
        const row = state.instances[index]
        if (attemptId !== (row.loginAttemptId || `cleanup-${row.id}`) || row.online || row.uin || row.hasTickets || !row.pendingLogin || row.transferSuspended)
          return json({ error: { code: "LOGIN_ATTEMPT_CHANGED" } }, 409)
        state.instances.splice(index, 1)
        state.connections = state.connections.filter(row => row.instanceId !== id)
        state.deletes++
        return json({ ok: true })
      }
      if (path.endsWith("/password-login")) {
        state.passwordStarts++
        assert.equal(typeof body.uin, "string")
        assert.equal(typeof body.password, "string")
        if (state.passwordError) return json({ error: { code: state.passwordError } }, 409)
        const row = state.instances.find(item => path === `/instances/${item.id}/password-login`)
        if (!row) return json({ error: { code: "ACCOUNT_NOT_FOUND" } }, 404)
        row.loginAttemptId = `attempt-${++state.attempts}`
        Object.assign(row, { connected: true, error: null, state: "authenticating" })
        const { loginAttemptId } = row
        await state.onPassword(row, body)
        return json({ ok: true, loginAttemptId })
      }
      if (path.endsWith("/verification")) {
        const row = state.instances.find(item => path.startsWith(`/instances/${item.id}/`))
        if (attemptId && row?.loginAttemptId !== attemptId)
          return json({ error: { code: "LOGIN_ATTEMPT_CHANGED" } }, 409)
        if (req.method === "GET") return json({ challenge: state.challenge })
        assert.equal(body.id, state.challenge.id)
        if (state.verifyError) return json({ error: { code: state.verifyError } }, 422)
        state.onVerify(body.answer)
        return json({ ok: true })
      }
      if (path.endsWith("/stop")) {
        state.stops++
        const row = state.instances.find(item => path === `/instances/${item.id}/stop`)
        if (attemptId && row?.loginAttemptId !== attemptId)
          return json({ error: { code: "LOGIN_ATTEMPT_CHANGED" } }, 409)
        Object.assign(row, { connected: false, online: false, state: "stopped" })
        state.challenge = null
        return json({ ok: true })
      }
      if (path.endsWith("/start") || path.endsWith("/renew-qr")) {
        state.starts++
        if (state.startError) return json({ error: { code: state.startError } }, 409)
        const row = state.instances.find(item =>
          path === `/instances/${item.id}/start` || path === `/instances/${item.id}/renew-qr`,
        )
        if (!row) return json({ error: { code: "ACCOUNT_NOT_FOUND" } }, 404)
        row.loginAttemptId = `attempt-${++state.attempts}`
        Object.assign(row, { connected: true, error: null, state: "waiting-for-scan" })
        return json(row)
      }
      if (path.endsWith("/qr")) {
        const row = state.instances.find(item => path === `/instances/${item.id}/qr`)
        if (attemptId && attemptId !== row?.loginAttemptId)
          return json({ error: { code: "LOGIN_ATTEMPT_CHANGED" } }, 409)
        if (state.qrStatus === 202) return json({ code: "QR_NOT_READY" }, 202)
        if (state.qrStatus === 204) {
          res.writeHead(204)
          return res.end()
        }
        if (state.qrStatus === 409) return json({ error: { code: state.qrError } }, 409)
        res.writeHead(200, { "content-type": "image/png" })
        return res.end(png)
      }
      if (path === "/onebot/connections" && req.method === "GET") return json(state.connections)
      if (path === "/onebot/connections" && req.method === "POST") {
        assert.equal(body.kind, "reverse_ws")
        assert.equal(body.revision, undefined)
        assert.equal(body.instanceId, "*")
        const { accessToken, ...fields } = body
        const row = {
          ...fields,
          id: `connection-${state.connections.length + 1}`,
          revision: 1,
          hasAccessToken: Boolean(accessToken),
          status: {
            state: state.connected ? "connected" : "connecting",
            connected: state.connected,
            accounts: state.instances.map(row => ({
              instanceId: row.id,
              state: state.connected ? "connected" : "connecting",
              connected: state.connected,
            })),
          },
        }
        state.connections.push(row)
        state.onConnection(row)
        if (state.timeout) return json({ error: { code: "UPSTREAM_TIMEOUT" } }, 504)
        return json(row)
      }
      if (path.startsWith("/onebot/connections/") && req.method === "PUT") {
        state.updates++
        const row = state.connections.find(row => path.endsWith(`/${row.id}`))
        if (state.conflict) {
          state.conflict = false
          row.revision++
          return json({ error: { code: "ONEBOT_REVISION_CONFLICT" } }, 409)
        }
        assert.equal(body.revision, row.revision)
        const { accessToken, ...fields } = body
        Object.assign(row, fields, {
          revision: row.revision + 1,
          hasAccessToken: Boolean(accessToken),
        })
        state.onConnection(row)
        return json(row)
      }
      if (path.startsWith("/onebot/connections/") && req.method === "DELETE") {
        const row = state.connections.find(row => path.endsWith(`/${row.id}`))
        if (!row) return json({ error: { code: "ONEBOT_CONNECTION_NOT_FOUND" } }, 404)
        if (body.revision !== row.revision)
          return json({ error: { code: "ONEBOT_REVISION_CONFLICT" } }, 409)
        state.connections = state.connections.filter(item => item.id !== row.id)
        state.connectionDeletes++
        return json({ ok: true })
      }
      return json({ error: { code: "NOT_FOUND" } }, 404)
    } catch (err) {
      res.writeHead(500)
      res.end(JSON.stringify({ error: { message: err.message } }))
    }
  })
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve))
  const config = validateConfig({
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    username: "test-user",
    password: "test-password",
    pollIntervalMs: 100,
    syncIntervalMs: 30000,
    reconnectIntervalMs: 100,
    loginTimeoutSeconds: 1,
    oneBot: { connectTimeoutSeconds: 1 },
    ...overrides,
  })
  const bot = host()
  const adapter = new TongAdapter(config, bot)
  bot.adapter.push(adapter)
  // 测试独立驱动同步，避免定时任务影响精确的请求计数。
  adapter.runSync = async () => {}
  adapter.load()
  state.onConnection = connection => {
    if (connection.instanceId === "*" && state.connected)
      for (const row of state.instances) if (row.uin) {
        bot[row.uin] = registeredBot(row.uin)
        if (!bot.uin.includes(row.uin)) bot.uin.push(row.uin)
      }
  }
  t.after(async () => {
    await adapter.close()
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  })
  return { config, state, bot, adapter, api: adapter.api }
}

test("Tong.Bot 登录及运行状态码显示中文，并保留未知码诊断信息", () => {
  assert.equal(translateStatus("QR_EXPIRED"), "二维码已过期")
  assert.equal(translateStatus({ code: "QR_CANCELLED", message: "QR_CANCELLED" }), "扫码登录已取消")
  assert.match(translateStatus("登录失败：LOGIN_ACCOUNT_MISMATCH"), /QQ 与目标账号不一致/)
  assert.match(translateStatus("NEW_LOGIN_ERROR"), /未知错误码.*NEW_LOGIN_ERROR/)
  assert.equal(translateStatus("签名服务暂时不可用"), "签名服务暂时不可用")
})

test("配置兼容旧 YAML，默认 Linux 与嵌套 OneBot 默认值", () => {
  const config = validateConfig({
    baseUrl: "127.0.0.1:8080",
    oneBot: { url: "ws://localhost:2536/OneBotv11" },
  })
  assert.equal(config.baseUrl, "http://127.0.0.1:8080")
  assert.equal(config.oneBot.name, "Yunzai-Tong")
  assert.equal(resolveProtocol(config.defaultProtocol), profiles.Linux)
  assert.equal(resolveProtocol("macOS"), profiles.Mac)
  assert.throws(() => validateConfig({ oneBot: { url: "ws://host/?token=secret" } }), /OneBot/)
  assert.throws(() => validateConfig({ oneBot: { accessToken: "has space" } }), /Token/)
  assert.throws(() => validateConfig({ oneBot: { reconnectSeconds: 0 } }), /reconnectSeconds/)
})

test("Ticket 服务地址默认值、规范化与非法输入校验", () => {
  const defaults = validateConfig({})
  assert.equal(defaults.captchaApiUrl, "https://captcha-nt-api.928100.xyz/")
  assert.equal(defaults.captchaPageBase, "https://capnt.928100.xyz/")
  assert.equal(defaults.captchaAuto, true)
  const custom = validateConfig({
    captchaApiUrl: "https://ticket.example.com/api",
    captchaPageBase: "https://captcha.example.com/",
  })
  assert.equal(custom.captchaApiUrl, "https://ticket.example.com/api/")
  assert.equal(custom.captchaPageBase, "https://captcha.example.com/")
  for (const [field, value, pattern] of [
    ["captchaApiUrl", "", /不能为空/],
    ["captchaApiUrl", "ftp://ticket.example.com/", /http\/https/],
    ["captchaPageBase", "http://captcha.example.com/", /https/],
    ["captchaApiUrl", "https://user:pass@ticket.example.com/", /账号/],
    ["captchaPageBase", "https://captcha.example.com:8443/", /端口/],
    ["captchaApiUrl", "https://ticket.example.com/?key=1", /查询参数/],
    ["captchaPageBase", "not-a-url", /完整 URL/],
    ["captchaPageBase", "https://captcha.example.com/#x", /片段/],
  ])
    assert.throws(() => validateConfig({ [field]: value }), pattern)
  const upper = validateConfig({
    captchaApiUrl: "https://CAPTCHA-NT-API.928100.xyz",
    captchaPageBase: "https://CapNT.928100.xyz/",
  })
  assert.equal(upper.captchaApiUrl, "https://captcha-nt-api.928100.xyz/")
  assert.equal(upper.captchaPageBase, "https://capnt.928100.xyz/")
  // 接口地址允许 http，验证页地址仍限 https。
  assert.equal(
    validateConfig({ captchaApiUrl: "http://127.0.0.1" }).captchaApiUrl,
    "http://127.0.0.1/",
  )
  assert.equal(
    validateConfig({ captchaApiUrl: "http://ticket.example.com/api" }).captchaApiUrl,
    "http://ticket.example.com/api/",
  )
  // 接口地址支持本地端口，验证页地址仍不允许端口。
  assert.equal(
    validateConfig({ captchaApiUrl: "http://127.0.0.1:58150/" }).captchaApiUrl,
    "http://127.0.0.1:58150/",
  )
  assert.equal(
    validateConfig({ captchaApiUrl: "http://127.0.0.1:58150/api" }).captchaApiUrl,
    "http://127.0.0.1:58150/api/",
  )
})

test("反向 WS 自动地址、路径前缀、HTTPS 和 Bearer 鉴权", () => {
  assert.equal(connectionSettings(validateConfig()).url, "ws://127.0.0.1:2536/OneBotv11")
  const secure = connectionSettings(validateConfig(), {
    url: "https://example.test/bot/",
    auth: { Authorization: "Bearer test-token" },
  })
  assert.equal(secure.url, "wss://example.test/bot/OneBotv11")
  assert.equal(secure.accessToken, "test-token")
  assert.throws(
    () => connectionSettings(validateConfig(), { auth: { Custom: "secret" } }),
    /额外鉴权/,
  )
  assert.throws(
    () =>
      connectionSettings(validateConfig({ oneBot: { accessToken: "other" } }), {
        auth: { Authorization: "Bearer expected" },
      }),
    /不一致/,
  )
})

test("全局连接状态按实例分别判断", () => {
  const connection = {
    status: {
      state: "partial",
      connected: true,
      accounts: [
        { instanceId: "connected", state: "connected" },
        { instanceId: "failed", state: "error", error: "连接失败" },
      ],
    },
  }
  assert.equal(connectionStatus(connection, "failed").state, "error")
  assert.equal(nodeConnected(connection, "connected"), true)
  assert.equal(nodeConnected(connection, "failed"), false)
  assert.equal(connectionStatus(connection, "pending"), undefined)
  assert.equal(nodeConnected(connection, "pending"), false)
})
test("管理认证复用，失效后只重新登录一次", async t => {
  const { api, state } = await fixture(t)
  await Promise.all([api.instances(), api.connections()])
  assert.equal(state.logins, 1)
  state.expire = true
  await Promise.all([api.instances(), api.connections()])
  assert.equal(state.logins, 2)
})

test("二维码兼容 202/PNG/204 与取消错误", async t => {
  const { api, state } = await fixture(t)
  state.qrStatus = 202
  assert.equal(await api.qr("id"), null)
  state.qrStatus = 200
  assert.deepEqual(await api.qr("id"), png)
  state.qrStatus = 204
  assert.equal(await api.qr("id"), null)
  state.qrStatus = 409
  await assert.rejects(api.qr("id"), { code: "QR_CANCELLED" })
})

test("多账号共用一条全局反向 WS，且不注册自有消息机器人", async t => {
  const { state, adapter, bot } = await fixture(t)
  state.instances.push(
    instance(),
    instance({ id: "instance-2", uin: 654321 }),
    instance({ id: "pending", uin: 0, online: false }),
  )
  await adapter.syncAccounts()
  assert.equal(state.connections.length, 1)
  assert.equal(state.connections[0].instanceId, "*")
  assert.equal(state.connections[0].reportSelfMessage, false)
  assert.equal(state.connections[0].kind, "reverse_ws")
  assert.equal(state.connections[0].enabled, true)
  assert.equal(bot.events.length, 0)
  assert.deepEqual(bot.uin, [123456, 654321])
  assert.ok(bot.uin.every(id => bot[id].adapter.name === "OneBotv11"))
  assert.equal(
    state.requests.some(row => row.path.startsWith("/debug/")),
    false,
  )
})

test("升级时保留旧实例级同名连接，不自动迁移、删除或额外创建并行连接", async t => {
  const { state, adapter } = await fixture(t)
  const rows = [instance({ id: "legacy-1" }), instance({ id: "legacy-2", uin: 654321 })]
  state.instances.push(...rows)
  const { accessToken, ...settings } = adapter.settings
  state.connections.push(
    ...rows.map((row, index) => ({
      ...settings,
      instanceId: row.id,
      id: `legacy-connection-${index + 1}`,
      revision: 1,
      hasAccessToken: Boolean(accessToken),
      status: { state: "connected" },
    })),
  )
  const original = structuredClone(state.connections)
  await adapter.syncAccounts()
  assert.match(adapter.syncErrors.get("global"), /已保留原配置/)
  assert.deepEqual(state.connections, original)
  assert.equal(state.updates, 0)
  assert.equal(state.connectionDeletes, 0)
  assert.equal(state.requests.filter(r => r.path.startsWith("/onebot/") && r.method !== "GET").length, 0)
})
test("重复及并发同步不重复创建或更新连接", async t => {
  const { state, adapter } = await fixture(t)
  const row = instance()
  state.instances.push(row)
  await Promise.all([
    adapter.ensureConnection(row),
    adapter.ensureConnection(row),
    adapter.syncAccounts(),
  ])
  await adapter.syncAccounts()
  assert.equal(state.connections.length, 1)
  assert.equal(state.updates, 0)
})

test("新账号加入时复用全局连接，保留历史账号的 WS", async t => {
  const { state, adapter, bot } = await fixture(t, {
    oneBot: { accessToken: "token-1", connectTimeoutSeconds: 1 },
  })
  state.instances.push(instance({ id: "history-1" }), instance({ id: "history-2", uin: 654321 }))
  await adapter.syncAccounts()
  const saved = structuredClone(state.connections)
  delete saved[0].status
  const sockets = state.instances.map(row => bot[row.uin].ws)
  state.requests.length = 0
  await adapter.login({ key: "new-account" }, message => {
    if (Array.isArray(message)) {
      const row = state.instances.at(-1)
      Object.assign(row, { online: true, uin: 789012, state: "online" })
      bot[row.uin] = registeredBot(row.uin)
      bot.uin.push(row.uin)
      state.connections[0].status.accounts.push({
        instanceId: row.id,
        state: "connected",
        connected: true,
      })
    }
  })
  await adapter.syncAccounts()
  assert.equal(state.connections.length, 1)
  const current = structuredClone(state.connections)
  delete current[0].status
  assert.deepEqual(current, saved)
  assert.equal(bot[123456].ws, sockets[0])
  assert.equal(bot[654321].ws, sockets[1])
  assert.equal(state.updates, 0)
  assert.deepEqual(
    state.requests
      .filter(row => row.path.startsWith("/onebot/connections") && row.method !== "GET")
      .map(row => row.method),
    [],
  )
})

test("已保存 Token 不回显，重启后正确应用一次且后续不反复更新", async t => {
  const { state, adapter } = await fixture(t, {
    oneBot: { accessToken: "token-1", connectTimeoutSeconds: 1 },
  })
  const row = instance()
  state.instances.push(row)
  await adapter.ensureConnection(row)
  assert.equal(state.connections[0].accessToken, undefined)
  adapter.connectionCache.clear()
  await adapter.ensureConnection(row)
  await adapter.ensureConnection(row)
  assert.equal(state.updates, 1)
})

test("仅更新受管连接，带版本号并恢复一次版本冲突", async t => {
  const { state, adapter } = await fixture(t)
  const row = instance()
  state.instances.push(row)
  await adapter.ensureConnection(row)
  state.connections[0].url = "ws://old.test/OneBotv11"
  state.conflict = true
  await adapter.ensureConnection(row)
  assert.equal(state.updates, 2)
  assert.equal(state.connections[0].url, "ws://127.0.0.1:2536/OneBotv11")
})

test("保留用户已有的其他反向 WS 连接", async t => {
  const { state, adapter } = await fixture(t)
  const row = instance()
  state.instances.push(row)
  const own = {
    id: "manual",
    instanceId: "*",
    name: "OtherApp",
    kind: "reverse_ws",
    url: "ws://other.test/",
  }
  state.connections.push(own)
  await assert.rejects(adapter.ensureConnection(row), /已有其他全局反向 WS/)
  assert.deepEqual(state.connections, [own])
})

test("连接创建结果未知时不重发，下次同步读取并复用已保存配置", async t => {
  const { state, adapter } = await fixture(t)
  const row = instance()
  state.instances.push(row)
  state.timeout = true
  await assert.rejects(adapter.ensureConnection(row), { status: 504 })
  assert.equal(state.connections.length, 1)
  state.timeout = false
  await adapter.ensureConnection(row)
  assert.equal(state.connections.length, 1)
})

test("再次发起扫码会替换旧任务并创建新实例，旧任务不能抢回连接", async t => {
  const { state, adapter, bot } = await fixture(t)
  let firstQr
  const firstMessages = []
  const first = adapter.login(
    { key: "scan", requesterId: "2339890945" },
    message => {
      firstMessages.push(message)
      if (Array.isArray(message)) firstQr?.()
    },
  ).catch(error => error)
  await new Promise(resolve => (firstQr = resolve))

  const secondMessages = []
  const second = adapter.login(
    { key: "scan", requesterId: "2339890945" },
    message => {
      secondMessages.push(message)
      if (Array.isArray(message)) {
        Object.assign(state.instances.at(-1), { online: true, uin: 123456, state: "online" })
      }
    },
  )
  const row = await second
  const oldResult = await first
  assert.equal(oldResult.name, "AbortError")
  assert.equal(row.profile, profiles.Linux)
  assert.equal(state.creates, 2)
  assert.equal(state.starts, 2)
  assert.equal(state.deletes, 1)
  assert.equal(firstMessages.filter(message => Array.isArray(message)).length, 1)
  assert.equal(secondMessages.filter(message => Array.isArray(message)).length, 1)
  assert.equal(secondMessages.at(-1), "登录成功，共 1 个账号")
  assert.equal(bot[123456].adapter.name, "OneBotv11")
  assert.equal(adapter.pending.size, 0)
})

test("QR 失败删除对应实例，再次触发重新创建；外部删除后也释放锁", async t => {
  const { state, adapter } = await fixture(t)
  state.qrStatus = 409
  for (let attempt = 0; attempt < 2; attempt++) {
    await assert.rejects(
      adapter.login({ key: "same" }, () => {}),
      /QR_CANCELLED/,
    )
    assert.equal(state.instances.length, 0)
    assert.equal(adapter.instanceLocks.size, 0)
    assert.equal(adapter.pending.size, 0)
  }
  assert.equal(state.creates, 2)
  assert.equal(state.deletes, 2)
  state.qrStatus = 200
  await assert.rejects(
    adapter.login({ key: "same" }, message => {
      if (Array.isArray(message)) state.instances.length = 0
    }),
    /已被删除/,
  )
  assert.equal(adapter.instanceLocks.size, 0)
})

test("QQ 在线即返回登录成功，OneBot 未连接且云崽尚未注册也保留实例", async t => {
  const { state, adapter, bot } = await fixture(t)
  state.connected = false
  state.instances.push(instance())
  const messages = []
  const row = await adapter.login({ key: "not-connected", target: "123456" }, message => messages.push(message))
  assert.equal(row.online, true)
  assert.deepEqual(messages, ["登录成功，共 1 个账号"])
  assert.equal(state.connections.length, 1)
  assert.equal(state.connections[0].status.connected, false)
  assert.equal(bot[123456], undefined)
  assert.equal(state.instances.length, 1)
  assert.equal(state.deletes + state.stops, 0)
})

test("已有账号保持原协议，过滤实例白名单和其他适配器冲突", async t => {
  const { state, adapter, bot } = await fixture(t)
  state.instances.push(instance({ profile: profiles.Mac }))
  const row = await adapter.login({ key: "existing", target: "123456" }, () => {})
  assert.equal(row.profile, profiles.Mac)
  assert.equal(state.starts, 0)
  assert.equal(state.creates, 0)
  const protectedRow = await adapter.login(
    { key: "protocol", target: "123456", protocol: "Linux" },
    () => {},
  )
  assert.equal(protectedRow.profile, profiles.Mac)
  assert.equal(state.creates, 0)
  assert.equal(state.starts, 0)
  bot[123456] = { adapter: { name: "ICQQ" } }
  await assert.rejects(adapter.ensureConnection(row), /ICQQ/)
  adapter.config = { ...adapter.config, instanceIds: ["other"] }
  await assert.rejects(adapter.ensureConnection(row), /instanceIds/)
})

test("卸载只停止登录管理，保留 OneBot 账号与服务端连接", async t => {
  const { state, adapter, bot } = await fixture(t)
  state.instances.push(instance())
  await adapter.syncAccounts()
  const original = bot[123456]
  adapter.loginTasks.set("review", {})
  adapter.restoreCooldown.set("123456", Date.now())
  await adapter.close()
  assert.equal(adapter.loginTasks.size, 0)
  assert.equal(adapter.restoreCooldown.size, 0)
  assert.equal(bot[123456], original)
  assert.equal(state.connections.length, 1)
  assert.equal(bot.adapter.length, 0)
  assert.equal(bot.listenerCount("exit"), 0)
})

test("网络超时不会重试写配置", async () => {
  let calls = 0
  const api = new TongApi(validateConfig(), async () => {
    calls++
    throw new DOMException("Timed out", "TimeoutError")
  })
  api.cookie = "tong_admin=mock"
  await assert.rejects(api.createConnection({}), { name: "TimeoutError" })
  assert.equal(calls, 1)
  api.close()
})

test("Yunzai 现有 OneBotv11 适配器接收标准群消息并通过 WS 发送回复动作", async t => {
  const cwd = process.cwd()
  const directory = await fs.mkdtemp(
    path.join(process.env.PI_SCRATCH_DIR || os.tmpdir(), "tong-onebot-test-"),
  )
  let cfg
  t.after(async () => {
    if (cfg) await Promise.all(Object.values(cfg.watcher).map(watcher => watcher.close()))
    process.chdir(cwd)
    await fs.rm(directory, { recursive: true, force: true })
  })
  // 宿主按 cwd 读取配置；使用默认配置的临时副本，兼容从任意目录启动测试。
  await fs.cp(
    new URL("../../../config/default_config/", import.meta.url),
    path.join(directory, "config/default_config"),
    { recursive: true },
  )
  process.chdir(directory)
  cfg = (await import("../../../lib/config/config.js")).default
  const bot = host()
  bot.wsf = {}
  bot.String = value => (typeof value === "string" ? value : value.toString())
  bot.makeError = (message, request, data) => Object.assign(new Error(message), data)
  globalThis.Bot = bot
  globalThis.logger = { magenta: value => value }
  await import("../../adapter/OneBotv11.js")
  // 当前宿主在群消息投递前异步补全成员；此测试只验证收发，独立模拟该准备步骤。
  t.mock.method(bot.adapter[0], "ensureMembers", async () => {})
  const onebot = bot.adapter[0]
  const requests = []
  const ws = {
    readyState: 1,
    sendMsg(request) {
      requests.push(request)
      queueMicrotask(() =>
        onebot.message(
          JSON.stringify({
            status: "ok",
            retcode: 0,
            data: { message_id: -42 },
            echo: request.echo,
          }),
          ws,
        ),
      )
    },
  }
  const account = {
    adapter: onebot,
    ws,
    fl: new Map(),
    gl: new Map(),
    gml: new Map(),
    sendApi: (action, params) => onebot.sendApi({ self_id: 123456 }, ws, action, params),
  }
  bot[123456] = account
  bot.uin.push(123456)
  onebot.message(
    JSON.stringify({
      self_id: 123456,
      post_type: "message",
      message_type: "group",
      sub_type: "normal",
      group_id: 345678,
      user_id: 234567,
      sender: { nickname: "用户" },
      message: [{ type: "text", data: { text: "#帮助" } }],
    }),
    ws,
  )
  await delay(0)
  assert.equal(bot.events.at(-1).name, "message.group.normal")
  assert.equal(bot.events.at(-1).data.message[0].text, "#帮助")
  const result = await onebot.sendGroupMsg(
    { self_id: 123456, bot: account, group_id: 345678 },
    "回复",
  )
  assert.equal(result.message_id, -42)
  assert.equal(requests[0].action, "send_msg")
  assert.deepEqual(requests[0].params.message, [{ type: "text", data: { text: "回复" } }])
})

test("#QQ登录 指令与默认主人权限保持兼容", async () => {
  globalThis.plugin = class {
    constructor(data) {
      Object.assign(this, data)
    }
  }
  const { TongCommand } = await import("../apps/tong.js")
  const command = new TongCommand()
  assert.equal(command.rule[0].permission, "master")
  const calls = []
  ctx.adapter = {
    active: true,
    load() {},
    async login(args) {
      calls.push(args)
    },
  }
  command.e = { self_id: "stdin", user_id: "stdin", msg: "#QQ登录 Linux" }
  command.reply = async () => {}
  await command.Login()
  assert.equal(calls[0].protocol, "Linux")
  ctx.adapter = null
  assert.equal(nodeConnected({ status: { state: "connected" } }), true)
})

test("实例名称使用触发者 QQ 和本地时间，分钟补零，无 QQ 时回退 Yunzai", () => {
  const date = new Date(2026, 11, 8, 6, 17)
  assert.equal(loginInstanceName("2339890945", date), "2339890945 - 2026/12/8 6:17")
  assert.equal(
    loginInstanceName(2339890945, new Date(2026, 11, 8, 6, 7)),
    "2339890945 - 2026/12/8 6:07",
  )
  assert.equal(loginInstanceName("stdin", date), "Yunzai - 2026/12/8 6:17")
  assert.equal(loginInstanceName("opaque-openid", date), "Yunzai - 2026/12/8 6:17")
})

test("协议登录错误删除本次实例，错误中不包含实例 ID 或重试指引", async t => {
  const { state, adapter } = await fixture(t)
  await assert.rejects(
    adapter.login({ key: "protocol-failure" }, message => {
      if (Array.isArray(message)) state.instances[0].error = "QR_TLV_UNSUPPORTED"
    }),
    err => err.message === "QR_TLV_UNSUPPORTED",
  )
  assert.equal(state.instances.length, 0)
  assert.equal(state.deletes, 1)
  assert.equal(adapter.pending.size, 0)
})

test("启动失败仅删除本次实例，保留其他历史实例", async t => {
  const { state, adapter } = await fixture(t)
  state.instances.push(
    instance({ id: "unrelated", uin: 0, online: false, connected: false, error: "OLD_FAILURE" }),
  )
  state.startError = "CONNECT_FAILED"
  await assert.rejects(
    adapter.login({ key: "start-failure" }, () => {}),
    /CONNECT_FAILED/,
  )
  assert.deepEqual(
    state.instances.map(row => row.id),
    ["unrelated"],
  )
  assert.equal(state.deletes, 1)
  assert.equal(state.requests.find(r => r.method === "DELETE").attemptId, "cleanup-instance-1")
})

test("扫码等待超时删除未登录实例，相同二维码只发送一次", async t => {
  const { state, adapter } = await fixture(t)
  const messages = []
  await assert.rejects(
    adapter.login({ key: "timeout" }, message => messages.push(message)),
    err => err.message === "扫码等待超时",
  )
  assert.equal(messages.length, 1)
  assert.ok(Array.isArray(messages[0]))
  assert.equal(state.instances.length, 0)
  assert.equal(state.deletes, 1)
  assert.equal(adapter.instanceLocks.size, 0)
})

test("插件卸载中止扫码时完成清理，再关闭管理 API", async t => {
  const { state, adapter } = await fixture(t)
  let receivedQr
  const ready = new Promise(resolve => {
    receivedQr = resolve
  })
  const login = adapter
    .login({ key: "cancel-on-close" }, message => {
      if (Array.isArray(message)) receivedQr()
    })
    .catch(err => err)
  await ready
  await adapter.close()
  assert.equal((await login).name, "AbortError")
  assert.equal(state.instances.length, 0)
  assert.equal(state.deletes, 1)
  assert.equal(adapter.pending.size, 0)
})

test("已有成功登录票据的账号重登失败时保留实例与票据", async t => {
  const { state, adapter } = await fixture(t)
  state.instances.push(instance({ online: false, connected: false, hasTickets: true }))
  state.qrStatus = 409
  await assert.rejects(
    adapter.login({ key: "saved-account", target: "123456" }, () => {}),
    /QR_CANCELLED/,
  )
  assert.equal(state.instances.length, 1)
  assert.equal(state.instances[0].hasTickets, true)
  assert.equal(state.deletes, 0)
})

test("扫码成功后 OneBot 尚未连接仍返回成功，不停止或删除账号", async t => {
  const { state, adapter } = await fixture(t)
  state.connected = false
  const messages = []
  const row = await adapter.login({ key: "ws-timeout" }, message => {
    messages.push(message)
    if (Array.isArray(message)) Object.assign(state.instances[0], { online: true, uin: 123456 })
  })
  assert.equal(row.online, true)
  assert.equal(messages.at(-1), "登录成功，共 1 个账号")
  assert.equal(state.instances.length, 1)
  assert.equal(state.connections.length, 1)
  assert.equal(state.deletes + state.stops, 0)
})

test("发送二维码失败时重新检查状态，不删除刚上线的实例", async t => {
  const { state, adapter } = await fixture(t)
  await assert.rejects(
    adapter.login({ key: "online-during-reply" }, message => {
      if (Array.isArray(message)) {
        Object.assign(state.instances[0], { online: true, uin: 123456 })
        throw new Error("回复失败")
      }
    }),
    /回复失败/,
  )
  assert.equal(state.instances.length, 1)
  assert.equal(state.deletes, 0)
})

test("删除失败保留登录错误并明确报告清理失败", async t => {
  const { state, adapter, bot } = await fixture(t)
  state.qrStatus = 409
  state.deleteFailure = true
  await assert.rejects(
    adapter.login({ key: "delete-failure" }, () => {}),
    err =>
      err.message.includes("QR_CANCELLED") &&
      err.message.includes("未能删除") &&
      !err.message.includes("instance-"),
  )
  assert.equal(state.instances.length, 1)
  assert.equal(state.deletes, 0)
  assert.equal(bot.logs.at(-1).level, "error")
})

test("登录指令引用原消息，扫码提示与 PNG 在同一条回复且不发送介绍", async t => {
  const { state, adapter } = await fixture(t)
  const { TongCommand } = await import("../apps/tong.js")
  const command = new TongCommand()
  command.e = { self_id: "stdin", user_id: "2339890945", message_id: "trigger", msg: "#QQ登录" }
  const replies = []
  command.reply = async (message, quote) => {
    replies.push({ message, quote })
    if (Array.isArray(message)) Object.assign(state.instances[0], { online: true, uin: 123456 })
  }
  ctx.adapter = adapter
  try {
    await command.Login()
    assert.equal(replies.length, 2)
    assert.equal(replies[0].quote, true)
    assert.deepEqual(replies[0].message, ["机器人QQ 摄像头 扫码登录", { type: "image", file: png }])
    assert.deepEqual(replies[1], { message: "登录成功，共 1 个账号", quote: true })
    assert.match(state.instances[0].displayName, /^2339890945 - /)
  } finally {
    ctx.adapter = null
  }
})

test("登录失败仅引用回复简短错误，支持从 sender 获取触发者 QQ", async t => {
  const { state, adapter } = await fixture(t)
  state.qrStatus = 409
  state.qrError = "QR_TLV_UNSUPPORTED"
  const { TongCommand } = await import("../apps/tong.js")
  const command = new TongCommand()
  command.e = {
    self_id: "stdin",
    user_id: "opaque",
    sender: { user_id: 2339890945 },
    msg: "#QQ登录",
  }
  const replies = []
  command.reply = async (message, quote) => replies.push({ message, quote })
  ctx.adapter = adapter
  try {
    await command.Login()
    assert.deepEqual(replies, [
      {
        message: "登录失败：QQ 返回了当前暂不支持的扫码验证信息",
        quote: true,
      },
    ])
    assert.equal(state.instances.length, 0)
    assert.equal(state.deletes, 1)
    const created = state.requests.find(row => row.path === "/instances" && row.method === "POST")
    assert.match(created.body.displayName, /^2339890945 - /)
  } finally {
    ctx.adapter = null
  }
})

test("登录成功统计所选范围的成功 QQ，排除空实例、失败实例并按 QQ 去重", async t => {
  const { state, adapter } = await fixture(t)
  state.instances.push(
    instance(),
    instance({ id: "saved", uin: 654321, online: false, hasTickets: true }),
    instance({ id: "duplicate", uin: "123456" }),
    instance({ id: "empty", uin: 0, online: false }),
    instance({ id: "failed", uin: 333333, online: false, hasTickets: false }),
    instance({ id: "excluded", uin: 999999 }),
  )
  adapter.config.instanceIds = ["instance-1", "saved", "duplicate", "empty", "failed"]
  const messages = []
  await adapter.login({ key: "count", target: "123456" }, message => messages.push(message))
  assert.deepEqual(messages, ["登录成功，共 2 个账号"])
})

test("最终在线状态不可用时禁止回复登录成功，保留账号", async t => {
  const { state, adapter } = await fixture(t)
  state.instances.push(instance())
  const originalEnsure = adapter.ensureConnection.bind(adapter)
  adapter.ensureConnection = async (...args) => {
    await originalEnsure(...args)
    adapter.api.instances = async () => {
      throw new Error("统计失败")
    }
  }
  globalThis.plugin ??= class {
    constructor(data) { Object.assign(this, data) }
  }
  const { TongCommand } = await import("../apps/tong.js")
  const command = new TongCommand()
  command.e = {
    self_id: "stdin",
    user_id: "2339890945",
    message_id: "trigger",
    msg: "#QQ登录 123456",
  }
  const replies = []
  command.reply = async (message, quote) => replies.push({ message, quote })
  ctx.adapter = adapter
  try {
    await command.Login()
    assert.deepEqual(replies, [{ message: "统计失败", quote: true }])
    assert.equal(state.deletes, 0)
    assert.equal(state.instances.length, 1)
  } finally {
    ctx.adapter = null
  }
})

async function loginCommand(event, replies, onReply = () => {}) {
  globalThis.plugin ??= class {
    constructor(data) {
      Object.assign(this, data)
    }
  }
  const { TongCommand } = await import("../apps/tong.js")
  const command = new TongCommand()
  command.e = event
  command.reply = async (message, quote) => {
    replies.push({ self_id: event.self_id, message, quote })
    await onReply(message)
  }
  return command
}

const groupLogin = overrides => ({
  self_id: 123456,
  group_id: 345678,
  user_id: 2339890945,
  time: 1800000000,
  message_id: "receiver-local-id",
  msg: "#QQ登录",
  ...overrides,
})

test("同一群消息经多个 Bot 并发及延迟上报，只创建一个实例并回复一次扫码与成功", async t => {
  const { state, adapter } = await fixture(t)
  ctx.adapter = adapter
  t.after(() => (ctx.adapter = null))
  const replies = []
  const online = message => {
    if (Array.isArray(message)) Object.assign(state.instances[0], { online: true, uin: 789012 })
  }
  const first = await loginCommand(groupLogin(), replies, online)
  const second = await loginCommand(
    groupLogin({ self_id: 654321, group_id: "345678", time: 1800000000000, message_id: -42 }),
    replies,
    online,
  )
  await Promise.all([first.Login(), second.Login()])
  const delayed = await loginCommand(
    groupLogin({ self_id: 789012, message_id: "another-receiver-id" }),
    replies,
    online,
  )
  await delayed.Login()
  assert.equal(state.creates, 1)
  assert.equal(state.starts, 1)
  assert.equal(replies.length, 2)
  assert.ok(replies.every(reply => reply.self_id === 123456 && reply.quote === true))
  assert.ok(Array.isArray(replies[0].message))
  assert.equal(replies[1].message, "登录成功，共 1 个账号")
})

test("登录快速失败后仍忽略原消息的其他 Bot 副本，新发送的命令可以再次登录", async t => {
  const { state, adapter } = await fixture(t)
  state.qrStatus = 409
  state.qrError = "QR_TLV_UNSUPPORTED"
  ctx.adapter = adapter
  t.after(() => (ctx.adapter = null))
  const replies = []
  const first = await loginCommand(groupLogin(), replies)
  await first.Login()
  const delayed = await loginCommand(groupLogin({ self_id: 654321, message_id: -42 }), replies)
  await delayed.Login()
  assert.equal(state.creates, 1)
  assert.equal(replies.length, 1)
  const retry = await loginCommand(groupLogin({ self_id: 654321, time: 1800000001 }), replies)
  await retry.Login()
  assert.equal(state.creates, 2)
  assert.equal(state.deletes, 2)
  assert.deepEqual(
    replies.map(reply => reply.message),
    [
      "登录失败：QQ 返回了当前暂不支持的扫码验证信息",
      "登录失败：QQ 返回了当前暂不支持的扫码验证信息",
    ],
  )
})

test("扫码期间再次发命令创建新实例，同一条消息的其他 Bot 副本仍去重", async t => {
  const { state, adapter } = await fixture(t)
  ctx.adapter = adapter
  t.after(() => (ctx.adapter = null))
  const replies = []
  let ready
  const qrReady = new Promise(resolve => (ready = resolve))
  const first = await loginCommand(groupLogin(), replies, message => {
    if (Array.isArray(message)) ready()
  })
  const pending = first.Login()
  await qrReady
  const next = await loginCommand(
    groupLogin({ self_id: 654321, time: 1800000001 }),
    replies,
    message => {
      if (Array.isArray(message))
        Object.assign(state.instances.at(-1), { online: true, uin: 789012, state: "online" })
    },
  )
  const copy = await loginCommand(groupLogin({ self_id: 789012, time: 1800000001 }), replies)
  await Promise.all([next.Login(), copy.Login()])
  assert.equal(state.creates, 2)
  assert.equal(replies.filter(reply => Array.isArray(reply.message)).length, 2)
  await pending
  assert.equal(replies.length, 3)
  assert.equal(replies.at(-1).message, "登录成功，共 1 个账号")
})

test("群内显式 @某个 Bot 时，其他 Bot 不抢占登录任务", async t => {
  const { state, adapter } = await fixture(t)
  ctx.adapter = adapter
  t.after(() => (ctx.adapter = null))
  const replies = []
  const event = groupLogin({ message: [{ type: "at", qq: "654321" }] })
  const other = await loginCommand(event, replies)
  await other.Login()
  assert.equal(state.creates, 0)
  assert.equal(replies.length, 0)
  const selected = await loginCommand({ ...event, self_id: 654321 }, replies, message => {
    if (Array.isArray(message)) Object.assign(state.instances[0], { online: true, uin: 789012 })
  })
  await selected.Login()
  assert.equal(state.creates, 1)
  assert.ok(replies.every(reply => reply.self_id === 654321))
  assert.equal(loginRequest(groupLogin({ at: 654321 })), null)
  assert.equal(loginRequest(groupLogin({ message: [{ type: "at", data: { qq: 654321 } }] })), null)
})

test("不同群、不同发起者及不同 Bot 的私聊登录相互独立", async t => {
  const { adapter } = await fixture(t)
  ctx.adapter = adapter
  t.after(() => (ctx.adapter = null))
  const calls = []
  adapter.loginFlow = async (request, send) => {
    calls.push(request.key)
    await send("登录成功")
  }
  const replies = []
  const events = [
    groupLogin(),
    groupLogin({ group_id: 456789 }),
    groupLogin({ user_id: "opaque", sender: { user_id: 99887766 } }),
    groupLogin({ group_id: undefined }),
    groupLogin({ group_id: undefined, self_id: 654321 }),
  ]
  const commands = await Promise.all(events.map(event => loginCommand(event, replies)))
  await Promise.all(commands.map(command => command.Login()))
  assert.equal(calls.length, 5)
  assert.equal(new Set(calls).size, 5)
  assert.equal(replies.length, 5)
})

test("缺少原始消息时间时短暂去重，窗口结束后允许再次发送相同登录命令", async t => {
  const { adapter } = await fixture(t)
  let now = 10000
  t.mock.method(Date, "now", () => now)
  let calls = 0
  adapter.loginFlow = async () => calls++
  const first = loginRequest(groupLogin({ time: undefined }))
  const copy = loginRequest(groupLogin({ time: undefined, self_id: 654321, message_id: -42 }))
  await adapter.login(first, () => {})
  await adapter.login(copy, () => {})
  assert.equal(calls, 1)
  now += 2001
  await adapter.login(first, () => {})
  assert.equal(calls, 2)
})

test("热更新普通配置保留带令牌连接，修改连接名和 WS 参数时只更新原连接一次", async t => {
  const { config, adapter, bot, state } = await fixture(t, {
    oneBot: { accessToken: "original-token", connectTimeoutSeconds: 1 },
  })
  state.instances.push(instance())
  await adapter.syncAccounts()
  const connection = state.connections[0]
  const revision = connection.revision
  const account = bot[123456]
  const runtime = new TongRuntime(config, bot, {})
  runtime.adapter = adapter
  runtime.closed = false
  runtime.exitHandler = () => {}
  t.mock.method(TongAdapter.prototype, "runSync", async () => {})
  t.after(async () => {
    await runtime.close()
    ctx.config = null
  })
  await runtime.update({ ...config, permission: "all", defaultProtocol: "Mac" })
  await runtime.adapter.syncAccounts()
  assert.equal(state.creates, 0)
  assert.equal(state.updates, 0)
  assert.equal(connection.revision, revision)
  assert.equal(bot[123456], account)
  await runtime.update({
    ...runtime.adapter.config,
    oneBot: {
      ...config.oneBot,
      name: "Renamed-Tong",
      url: "ws://127.0.0.1:3000/OneBotv11",
      accessToken: "updated-token",
    },
  })
  await runtime.adapter.syncAccounts()
  assert.equal(state.connections.length, 1)
  assert.equal(state.connections[0], connection)
  assert.equal(connection.name, "Renamed-Tong")
  assert.equal(connection.url, "ws://127.0.0.1:3000/OneBotv11")
  assert.equal(state.updates, 1)
  assert.equal(connection.revision, revision + 1)
  const update = state.requests.find(row => row.method === "PUT")
  assert.equal(update.body.accessToken, "updated-token")
  await runtime.adapter.syncAccounts()
  assert.equal(state.updates, 1)
})

test("扫码期间配置更新等待成功后应用，保留当前协议与成功账号", async t => {
  const { config, adapter, bot, state } = await fixture(t)
  const runtime = new TongRuntime(config, bot, {})
  runtime.adapter = adapter
  runtime.closed = false
  runtime.exitHandler = () => {}
  t.mock.method(TongAdapter.prototype, "runSync", async () => {})
  t.after(async () => {
    await runtime.close()
    ctx.config = null
  })
  let ready, finish
  const qrReady = new Promise(resolve => (ready = resolve))
  const confirm = new Promise(resolve => (finish = resolve))
  const replies = []
  const login = runtime.run(current =>
    current.login({ key: "reload-during-qr" }, async message => {
      replies.push(message)
      if (Array.isArray(message)) {
        ready()
        await confirm
        Object.assign(state.instances[0], { online: true, uin: 123456 })
      }
    }),
  )
  await qrReady
  const update = runtime.update({ ...config, defaultProtocol: "Mac" })
  await delay(0)
  assert.equal(runtime.adapter, adapter)
  assert.equal(adapter.controller.signal.aborted, false)
  finish()
  await login
  await update
  assert.equal(replies.at(-1), "登录成功，共 1 个账号")
  assert.equal(state.instances[0].profile, profiles.Linux)
  assert.equal(runtime.adapter.config.defaultProtocol, "Mac")
  assert.equal(state.deletes, 0)
  assert.equal(state.connections.length, 1)
})

test("100 个并发实例读取只发送一次 HTTP GET，下一轮仍读取新状态", async t => {
  const { api, state, adapter } = await fixture(t)
  const signal = adapter.controller.signal
  await Promise.all(Array.from({ length: 100 }, () => api.instances({ signal })))
  assert.equal(state.requests.filter(row => row.path === "/instances").length, 1)
  state.instances.push(instance())
  assert.equal((await api.instances({ signal })).length, 1)
  assert.equal(state.requests.filter(row => row.path === "/instances").length, 2)
  assert.equal(api.reads.size, 0)
})

test("账号命令只回复 Linux、Mac 与总数量，不查询连接详情", async t => {
  const { state, adapter } = await fixture(t)
  state.instances.push(
    instance(),
    instance({ id: "second", uin: 654321, online: false }),
    instance({ id: "mac", uin: 789012, profile: profiles.Mac }),
  )
  const connections = t.mock.method(adapter.api, "connections", async () => {
    throw new Error("不应读取连接详情")
  })
  const { TongCommand } = await import("../apps/tong.js")
  const command = new TongCommand()
  const replies = []
  command.reply = async (message, quote) => replies.push({ message, quote })
  ctx.adapter = adapter
  t.after(() => {
    ctx.adapter = null
  })
  await command.List()
  assert.deepEqual(replies, [{ message: "Linux 2\nMac 1\n共 3", quote: true }])
  assert.equal(connections.mock.callCount(), 0)
  assert.equal(state.requests.filter(row => row.path === "/instances").length, 1)
})

test("账号数量遵循实例白名单", async t => {
  const { state, adapter } = await fixture(t, { instanceIds: ["allowed-mac"] })
  state.instances.push(instance(), instance({ id: "allowed-mac", profile: profiles.Mac }))
  const { TongCommand } = await import("../apps/tong.js")
  const command = new TongCommand()
  const replies = []
  command.reply = async message => replies.push(message)
  ctx.adapter = adapter
  t.after(() => {
    ctx.adapter = null
  })
  await command.List()
  assert.deepEqual(replies, ["Linux 0\nMac 1\n共 1"])
})

test("没有账号时仍只输出三行零数量", async t => {
  const { adapter } = await fixture(t)
  const { TongCommand } = await import("../apps/tong.js")
  const command = new TongCommand()
  const replies = []
  command.reply = async message => replies.push(message)
  ctx.adapter = adapter
  t.after(() => {
    ctx.adapter = null
  })
  await command.List()
  assert.deepEqual(replies, ["Linux 0\nMac 0\n共 0"])
})

const passwordRequest = {
  key: "password-private",
  target: "123456",
  uin: "123456",
  password: "test QQ password",
}
const challenge = (kind, fields = {}) => ({
  id: `challenge-${kind}`,
  kind,
  expiresAt: Date.now() + 60000,
  ...fields,
})

test("密码登录创建指定协议实例，QQ 上线后报告成功并保存 OneBot 配置", async t => {
  const { adapter, state } = await fixture(t)
  state.onPassword = (row, body) => {
    assert.equal(body.password, passwordRequest.password)
    Object.assign(row, { uin: Number(body.uin), online: true, hasTickets: true, state: "online" })
  }
  const messages = []
  const row = await adapter.login({ ...passwordRequest, protocol: "Mac" }, message =>
    messages.push(message),
  )
  assert.equal(row.profile, profiles.Mac)
  assert.equal(state.passwordStarts, 1)
  assert.equal(state.starts, 0)
  assert.equal(
    state.requests.some(item => item.path.endsWith("/qr")),
    false,
  )
  assert.deepEqual(messages, ["登录成功，共 1 个账号"])
  assert.equal(state.connections.length, 1)
  assert.equal(adapter.verifications.size, 0)
  assert.equal(adapter.instanceLocks.size, 0)
})

test("密码登录多步验证、验证码前导零、重复提交防护与会话隔离", async t => {
  const { adapter, state } = await fixture(t)
  state.onPassword = row => {
    row.state = "waiting-for-sms-request"
    state.challenge = challenge("sms_request", { receive: true, uplink: false })
  }
  let ready
  const prompted = new Promise(resolve => {
    ready = resolve
  })
  const messages = []
  const login = adapter.login(passwordRequest, message => {
    messages.push(message)
    ready()
  })
  await prompted
  await assert.rejects(
    adapter.verifyLogin("other-private", "收短信", () => {}),
    /没有待处理/,
  )
  state.onVerify = answer => assert.deepEqual(answer, { kind: "send_sms" })
  await adapter.verifyLogin(passwordRequest.key, "收短信", () => {})
  await assert.rejects(
    adapter.verifyLogin(passwordRequest.key, "收短信", () => {}),
    /已提交/,
  )
  state.challenge = challenge("sms", { resendAt: 0, invalid: false })
  state.instances[0].state = "waiting-for-sms"
  state.onVerify = answer => {
    assert.deepEqual(answer, { kind: "sms", code: "012345" })
    Object.assign(state.instances[0], {
      online: true,
      hasTickets: true,
      uin: 123456,
      state: "online",
    })
    state.challenge = null
  }
  await adapter.verifyLogin(passwordRequest.key, "012345", () => {})
  await login
  assert.equal(messages.filter(message => String(message).includes("获取验证码")).length, 1)
  assert.equal(messages.at(-1), "登录成功，共 1 个账号")
  assert.equal(adapter.pending.size, 0)
})

test("验证输入错误不会结束密码登录，修正后可以再次提交", async t => {
  const { adapter, state } = await fixture(t)
  let ready
  const prompted = new Promise(resolve => {
    ready = resolve
  })
  state.onPassword = row => {
    row.state = "waiting-for-verify-uin"
    state.challenge = challenge("verify_uin")
  }
  const login = adapter.login(passwordRequest, () => ready())
  await prompted
  state.verifyError = "LOGIN_VERIFY_UIN_MISMATCH"
  await assert.rejects(
    adapter.verifyLogin(passwordRequest.key, "654321", () => {}),
    { code: state.verifyError },
  )
  assert.equal(adapter.pending.size, 1)
  state.verifyError = ""
  state.onVerify = () => Object.assign(state.instances[0], { online: true, uin: 123456 })
  await adapter.verifyLogin(passwordRequest.key, "123456", () => {})
  await login
})

for (const cancel of [true, false])
  test(`密码登录${cancel ? "取消" : "超时"}停止任务，保留旧票据并释放锁`, async t => {
    const { adapter, state } = await fixture(t)
    state.instances.push(instance({ online: false, connected: false, hasTickets: true }))
    state.onPassword = row => {
      row.state = cancel ? "waiting-for-device" : "waiting-for-sms"
      state.challenge = cancel
        ? challenge("device", { url: "https://accounts.qq.com/safe/verify?sig=test" })
        : challenge("sms", { resendAt: 0 })
    }
    let ready
    const prompted = new Promise(resolve => {
      ready = resolve
    })
    const messages = []
    const login = adapter.login({ ...passwordRequest, requesterId: "2339890945" }, message => {
      messages.push(message)
      ready()
    })
    const rejected = assert.rejects(login, cancel ? /密码登录已取消/ : /密码登录等待超时/)
    await prompted
    if (cancel) {
      const expected = "用原QQ 123456 扫码授权\n可用 相册扫码 长按识别"
      assert.equal(messages[0][0], expected)
      await adapter.verifyLogin(passwordRequest.key, "", message => {
        assert.equal(message[0], expected)
      })
      await adapter.cancelLogin(passwordRequest.key)
    }
    await rejected
    assert.equal(state.stops, 1)
    assert.equal(state.deletes, 0)
    assert.equal(state.instances[0].hasTickets, true)
    assert.equal(adapter.pending.size, 0)
    assert.equal(adapter.verifications.size, 0)
    assert.equal(adapter.instanceLocks.size, 0)
  })

test("密码错误清理新实例，已有在线账号不会重复发送密码", async t => {
  const { adapter, state } = await fixture(t)
  state.onPassword = row =>
    Object.assign(row, { connected: false, state: "error", error: "LOGIN_PASSWORD_INVALID" })
  await assert.rejects(
    adapter.login(passwordRequest, () => {}),
    /LOGIN_PASSWORD_INVALID/,
  )
  assert.equal(state.deletes, 1)
  assert.equal(state.stops, 0)
  state.instances.push(instance({ hasTickets: true }))
  await adapter.login(passwordRequest, () => {})
  assert.equal(state.passwordStarts, 1)
})

test("已有密码登录任务会被新的密码请求替换", async t => {
  const { adapter, state } = await fixture(t)
  state.instances.push(instance({ online: false, connected: true, hasTickets: true }))
  let prompted
  const ready = new Promise(resolve => (prompted = resolve))
  state.onPassword = row => {
    row.state = "waiting-for-device-choice"
    state.challenge = challenge("device_choice")
    prompted()
  }
  const first = adapter.login(passwordRequest, () => {}).catch(error => error)
  await ready
  state.onPassword = row => Object.assign(row, { online: true, uin: 123456, state: "online" })
  const second = await adapter.login({ ...passwordRequest, password: "new password" }, () => {})
  const old = await first
  assert.equal(old.name, "AbortError")
  assert.equal(second.uin, 123456)
  assert.equal(state.passwordStarts, 2)
  assert.equal(state.stops, 0)
  assert.equal(state.deletes, 0)
})

test("密码指令保留密码中的空格，回复不引用原命令，群聊不提交密码", async t => {
  const { adapter, state } = await fixture(t)
  const { TongCommand } = await import("../apps/tong.js")
  ctx.adapter = adapter
  t.after(() => {
    ctx.adapter = null
  })
  const command = new TongCommand()
  const replies = []
  command.reply = async (message, quote) => {
    replies.push({ message, quote })
  }
  command.e = {
    self_id: "stdin",
    user_id: "2339890945",
    group_id: 12345,
    msg: "#QQ登录 Mac 123456:has spaces",
  }
  state.onPassword = (row, body) => {
    assert.equal(body.password, "has spaces")
    Object.assign(row, { online: true, uin: 123456, state: "online" })
  }
  await command.Login()
  assert.equal(state.passwordStarts, 1)
  assert.equal(state.creates, 1)
  assert.equal(state.instances[0].profile, profiles.Mac)
  // 回复引用触发命令，避免链接成为孤立消息；回复正文仍不含密码。
  assert.ok(replies.every(reply => reply.quote === true))
  assert.ok(replies.every(reply => !String(reply.message).includes("has spaces")))
})

test("冒号密码参数保留原文，支持协议和别名，并校验空密码、分隔符及字节限制", () => {
  assert.equal(parsePasswordLogin("#Tong登录 Linux 123456:pass word ").password, "pass word ")
  assert.equal(parsePasswordLogin("#QQ登录123456: pass word ").password, " pass word ")
  assert.equal(parsePasswordLogin("#QQ登录123456:secret").uin, "123456")
  assert.equal(parsePasswordLogin("#QQ登录 Mac 123456:PWD").protocol, "Mac")
  assert.equal(parsePasswordLogin("#QQ登录 123456:Mac").password, "Mac")
  // 中文冒号与英文冒号等价。
  assert.equal(parsePasswordLogin("#QQ登录 3802610587：wanderer0103").uin, "3802610587")
  assert.equal(parsePasswordLogin("#QQ登录 3802610587：wanderer0103").password, "wanderer0103")
  assert.equal(parsePasswordLogin("#QQ登录3802610587：wanderer0103").password, "wanderer0103")
  assert.equal(parsePasswordLogin("#Tong登录 Mac 3802610587：wanderer0103").protocol, "Mac")
  assert.throws(() => parsePasswordLogin("#QQ登录123456：a：b"), /格式/)
  assert.throws(() => parsePasswordLogin("#QQ登录123456:" + "中".repeat(86)), /UTF-8/)
  assert.throws(() => parsePasswordLogin("#QQ登录123456:bad\0password"), /空字符/)
  for (const input of [
    "#QQ登录123456:",
    "#QQ登录123456:a:b",
    "#QQ登录 123456 secret",
    "#QQ密码登录 123456:secret",
  ])
    assert.throws(() => parsePasswordLogin(input), /格式/)
})

test("统一登录指令按冒号分流，兼容紧贴账号、可选协议与已有扫码用法", async t => {
  const { adapter } = await fixture(t)
  const { TongCommand } = await import("../apps/tong.js")
  ctx.adapter = adapter
  t.after(() => {
    ctx.adapter = null
  })
  const calls = []
  t.mock.method(adapter, "login", async (args, send) => {
    calls.push(args)
    await send("登录成功")
  })
  const command = new TongCommand()
  const replies = []
  command.e = { self_id: "stdin", user_id: "2339890945" }
  command.reply = async (message, quote) => {
    replies.push({ message, quote })
  }
  for (const [msg, protocol] of [
    ["#QQ登录123456:PWD", undefined],
    ["#QQ登录 123456:PWD", undefined],
    ["#QQ登录 123456：PWD", undefined],
    ["#QQ登录123456：PWD", undefined],
    ["#QQ登录 Mac 123456：PWD", "Mac"],
    ["#QQ登录 Linux 123456:PWD", "Linux"],
    ["#Tong登录123456:PWD", undefined],
  ]) {
    assert.ok(command.rule[0].reg.test(msg))
    command.e.msg = msg
    await command.Login()
    assert.equal(calls.at(-1).uin, "123456")
    assert.equal(calls.at(-1).password, "PWD")
    assert.equal(calls.at(-1).protocol, protocol)
    assert.equal(replies.at(-1).quote, true)
  }
  for (const [msg, target, protocol] of [
    ["#QQ登录", "", undefined],
    ["#QQ登录 Mac", "", "Mac"],
    ["#QQ登录 123456", "123456", undefined],
    ["#QQ登录 123456 Linux", "123456", "Linux"],
    ["#QQ登录 Mac instance-1", "instance-1", "Mac"],
  ]) {
    assert.ok(command.rule[0].reg.test(msg))
    command.e.msg = msg
    await command.Login()
    assert.equal(calls.at(-1).password, undefined)
    assert.equal(calls.at(-1).target, target)
    assert.equal(calls.at(-1).protocol, protocol)
    assert.equal(replies.at(-1).quote, true)
  }
  assert.equal(command.rule[0].reg.test("#QQ密码登录 123456:PWD"), false)
  const count = calls.length
  for (const msg of ["#QQ登录123456:", "#QQ登录123456:a:b"]) {
    command.e.msg = msg
    await command.Login()
    assert.equal(calls.length, count)
    assert.equal(replies.at(-1).quote, true)
    assert.match(replies.at(-1).message, /格式：#QQ登录 QQ号:密码/)
  }
})

for (const cancel of [true, false])
  test(`已有无票据实例密码登录${cancel ? "取消" : "失败"}后保留设备与配置`, async t => {
    const { adapter, state } = await fixture(t)
    state.instances.push(instance({ online: false, connected: false, hasTickets: false }))
    state.onPassword = row => {
      if (!cancel) Object.assign(row, { connected: false, error: "LOGIN_PASSWORD_INVALID" })
      else {
        row.state = "waiting-for-sms"
        state.challenge = challenge("sms", { resendAt: 0 })
      }
    }
    let ready
    const prompted = new Promise(resolve => {
      ready = resolve
    })
    const login = adapter.login(passwordRequest, () => ready())
    const rejected = assert.rejects(login, cancel ? /密码登录已取消/ : /LOGIN_PASSWORD_INVALID/)
    if (cancel) {
      await prompted
      await adapter.cancelLogin(passwordRequest.key)
    }
    await rejected
    assert.equal(state.deletes, 0)
    assert.equal(state.instances.length, 1)
    assert.equal(state.instances[0].id, "instance-1")
  })

test("重复密码登录会替换当前验证任务，不重复提交旧密码", async t => {
  const { adapter, state } = await fixture(t)
  let ready
  const prompted = new Promise(resolve => (ready = resolve))
  state.onPassword = row => {
    row.state = "waiting-for-device-choice"
    state.challenge = challenge("device_choice", { sms: false })
    ready()
  }
  const first = adapter.login(passwordRequest, () => {}).catch(error => error)
  await prompted
  state.onPassword = row => Object.assign(row, { online: true, uin: 123456, state: "online" })
  const second = await adapter.login({ ...passwordRequest, password: "new password" }, () => {})
  const old = await first
  assert.equal(old.name, "AbortError")
  assert.equal(second.uin, 123456)
  assert.equal(state.creates, 2)
  assert.equal(state.passwordStarts, 2)
  assert.equal(state.deletes, 1)
})

test("验证过期后新的密码登录直接替换旧任务并保留实例票据", async t => {
  const { adapter, state } = await fixture(t)
  state.instances.push(instance({ online: false, connected: false, hasTickets: true }))
  let ready
  const prompted = new Promise(resolve => (ready = resolve))
  state.onPassword = row => {
    row.state = "waiting-for-device-choice"
    state.challenge = challenge("device_choice")
    ready()
  }
  const first = adapter.login(passwordRequest, () => {}).catch(error => error)
  await prompted
  state.onPassword = (row, body) => {
    assert.equal(body.password, "new password")
    Object.assign(row, { online: true, uin: 123456, state: "online" })
  }
  const result = await adapter.login({ ...passwordRequest, password: "new password" }, () => {})
  const old = await first
  assert.equal(old.name, "AbortError")
  assert.equal(result.uin, 123456)
  assert.equal(state.creates, 0)
  assert.equal(state.passwordStarts, 2)
  assert.equal(state.deletes, 0)
  assert.equal(state.instances[0].hasTickets, true)
})

test("重新发送无密码登录指令会结束旧密码任务并新建扫码实例", async t => {
  const { adapter, state } = await fixture(t)
  let ready
  const prompted = new Promise(resolve => (ready = resolve))
  state.onPassword = row => {
    row.state = "waiting-for-device-choice"
    state.challenge = challenge("device_choice")
    ready()
  }
  const first = adapter.login(passwordRequest, () => {}).catch(error => error)
  await prompted
  state.qrStatus = 200
  const messages = []
  const row = await adapter.login({ key: passwordRequest.key }, message => {
    messages.push(message)
    if (Array.isArray(message)) Object.assign(state.instances.at(-1), { online: true, uin: 123456 })
  })
  const old = await first
  assert.equal(old.name, "AbortError")
  assert.equal(row.uin, 123456)
  assert.equal(state.passwordStarts, 1)
  assert.equal(state.starts, 1)
  assert.equal(state.creates, 2)
  assert.equal(state.deletes, 1)
  assert.equal(messages.filter(message => Array.isArray(message)).length, 1)
})

test("二维码失效后任务结束，用户再次发起登录可以重试", async t => {
  const { adapter, state } = await fixture(t)
  let ready
  const prompted = new Promise(resolve => (ready = resolve))
  const first = adapter.login({ key: "scan-retry" }, () => ready()).catch(error => error)
  await prompted
  state.qrStatus = 409
  const failed = await first
  assert.equal(failed.code, "QR_CANCELLED")
  assert.equal(state.deletes, 1)
  state.qrStatus = 200
  const second = await adapter.login({ key: "scan-retry" }, message => {
    if (Array.isArray(message)) Object.assign(state.instances[0], { online: true, uin: 123456 })
  })
  assert.equal(second.uin, 123456)
  assert.equal(state.creates, 2)
  assert.equal(state.starts, 2)
  assert.equal(state.deletes, 1)
})

test("同会话切换 QQ 时结束旧密码任务，再按新账号开始", async t => {
  const { adapter, state } = await fixture(t)
  let ready
  const prompted = new Promise(resolve => {
    ready = resolve
  })
  state.onPassword = row => {
    row.state = "waiting-for-device-choice"
    state.challenge = challenge("device_choice")
  }
  const first = adapter.login(passwordRequest, () => ready()).catch(error => error)
  await prompted
  state.onPassword = (row, body) => {
    assert.equal(state.stops, 1)
    assert.equal(body.uin, "654321")
    Object.assign(row, { online: true, uin: 654321 })
  }
  await adapter.login({ ...passwordRequest, target: "654321", uin: "654321" }, () => {})
  await first
  assert.equal(state.passwordStarts, 2)
  assert.equal(state.deletes, 1)
  assert.equal(state.instances.length, 1)
  assert.equal(state.instances[0].uin, 654321)
})

test("新的密码请求读取失败时保留旧任务", async t => {
  const { adapter, state } = await fixture(t)
  let ready
  const prompted = new Promise(resolve => (ready = resolve))
  state.onPassword = row => {
    row.state = "waiting-for-device-choice"
    state.challenge = challenge("device_choice")
    ready()
  }
  const first = adapter.login(passwordRequest, () => {}).catch(error => error)
  await prompted
  const read = t.mock.method(adapter.api, "instances", async () => {
    throw new Error("服务暂时不可用")
  })
  await assert.rejects(adapter.login(passwordRequest, () => {}), /服务暂时不可用/)
  assert.equal(adapter.pending.size, 1)
  assert.equal(state.stops, 0)
  read.mock.restore()
  await adapter.cancelLogin(passwordRequest.key)
  const old = await first
  assert.match(old.message, /密码登录已取消/)
  assert.equal(state.passwordStarts, 1)
})

test("新的密码请求不会被旧任务 Promise 阻塞", async t => {
  const { adapter, state } = await fixture(t)
  let ready
  const prompted = new Promise(resolve => (ready = resolve))
  state.onPassword = row => {
    row.state = "waiting-for-device-choice"
    state.challenge = challenge("device_choice")
    ready()
  }
  const first = adapter.login(passwordRequest, () => {}).catch(error => error)
  await prompted
  state.onPassword = row => Object.assign(row, { online: true, uin: 123456, state: "online" })
  const second = await adapter.login({ ...passwordRequest, password: "new password" }, () => {})
  const old = await first
  assert.equal(old.name, "AbortError")
  assert.equal(second.uin, 123456)
  assert.equal(state.passwordStarts, 2)
})

test("已有无票据扫码实例失败后保留历史实例，按原 QQ 目标可再次发起", async t => {
  const { adapter, state } = await fixture(t)
  state.instances.push(
    instance({ id: "existing-scan", online: false, connected: false, hasTickets: false }),
  )
  let ready
  const prompted = new Promise(resolve => (ready = resolve))
  const request = { key: "target-scan", target: "123456" }
  const first = adapter.login(request, () => ready()).catch(error => error)
  await prompted
  state.qrStatus = 409
  const failed = await first
  assert.equal(failed.code, "QR_CANCELLED")
  assert.equal(state.stops, 0)
  assert.equal(state.deletes, 0)
  assert.equal(state.creates, 0)
  state.qrStatus = 200
  const second = await adapter.login(request, message => {
    if (Array.isArray(message)) Object.assign(state.instances[0], { online: true, uin: 123456 })
  })
  assert.equal(second.uin, 123456)
  assert.equal(state.starts, 2)
  assert.equal(state.instances.length, 1)
})

test("滑块默认自动查询 Ticket，成功后自动提交并继续登录", async t => {
  const { adapter, state } = await fixture(t, {
    captchaApiUrl: "https://ticket.example.com/api/",
    captchaPageBase: "https://captcha.example.com/",
    loginTimeoutSeconds: 5,
  })
  let ready
  const prompted = new Promise(resolve => {
    ready = resolve
  })
  const url = "https://ti.qq.com/safe/tools/captcha/sms-verify-login?aid=2033523867&uin=123456"
  state.onPassword = row => {
    row.state = "waiting-for-captcha"
    state.challenge = challenge("captcha", { url })
  }
  const queried = []
  const fetch = t.mock.fn(async ticketUrl => {
    queried.push(ticketUrl)
    const body =
      queried.length < 2
        ? { status: "1" }
        : { status: "0", ticket: "auto-ticket", randstr: "auto-randstr" }
    return { ok: true, json: async () => body }
  })
  adapter.fetch = fetch
  const messages = []
  const login = adapter.login(passwordRequest, message => {
    messages.push(message)
    if (message === "https://captcha.example.com/?aid=2033523867&uin=123456") ready()
  })
  await prompted
  state.onVerify = answer => {
    assert.deepEqual(answer, { kind: "captcha", ticket: "auto-ticket", randstr: "auto-randstr" })
    Object.assign(state.instances[0], { online: true, uin: 123456, state: "online" })
  }
  await login
  assert.ok(queried.length >= 2)
  assert.equal(queried[0], "https://ticket.example.com/api/?key=123456")
  // 自动模式只回链接，不带多余说明。
  assert.equal(messages[0], "https://captcha.example.com/?aid=2033523867&uin=123456")
  assert.ok(messages.every(message => !String(message).includes("自动获取 Ticket 中")))
  assert.equal(fetch.mock.callCount(), queried.length)
  assert.ok(
    messages.some(message =>
      String(message).includes("https://captcha.example.com/?aid=2033523867&uin=123456"),
    ),
  )
  assert.equal(messages.at(-1), "登录成功，共 1 个账号")
})

test("自动 Ticket 接口失败后回退手动验证提示，登录任务不中断", async t => {
  const { adapter, state } = await fixture(t, {
    captchaRetry: 1,
    captchaTimeoutSeconds: 10,
    loginTimeoutSeconds: 8,
  })
  const url = "https://ti.qq.com/safe/tools/captcha/sms-verify-login?aid=1&uin=123456"
  state.onPassword = row => {
    row.state = "waiting-for-captcha"
    state.challenge = challenge("captcha", { url })
  }
  adapter.fetch = async () => {
    throw new Error("网络不可达")
  }
  const messages = []
  const login = adapter.login(passwordRequest, message => messages.push(message))
  const until = async condition => {
    const deadline = Date.now() + 5000
    while (!condition()) {
      if (Date.now() > deadline) throw new Error("等待回退提示超时")
      await delay(20)
    }
  }
  await until(() => messages.some(message => String(message).includes("请手动完成验证")))
  assert.equal(
    adapter.captchaFallback(adapter.loginTasks.get(passwordRequest.key)),
    "自动获取 Ticket 失败（网络不可达），请手动完成验证。",
  )
  state.onVerify = answer => {
    assert.deepEqual(answer, { kind: "captcha", ticket: "manual", randstr: "manual-r" })
    Object.assign(state.instances[0], { online: true, uin: 123456 })
  }
  await adapter.verifyLogin(passwordRequest.key, "manual manual-r", () => {})
  await login
  assert.equal(messages.at(-1), "登录成功，共 1 个账号")
})

test("自动 Ticket 可关闭，关闭后仍走手动验证提示", async t => {
  const { adapter, state } = await fixture(t, { captchaAuto: false })
  state.onPassword = row => {
    row.state = "waiting-for-captcha"
    state.challenge = challenge("captcha", {
      url: "https://ti.qq.com/safe/tools/captcha/sms-verify-login?aid=2033523867&uin=123456",
    })
  }
  let ready
  const prompted = new Promise(resolve => {
    ready = resolve
  })
  const messages = []
  const login = adapter.login(passwordRequest, message => {
    messages.push(message)
    ready()
  })
  await prompted
  assert.match(String(messages[0]), /提交结果|ticket randstr/)
  assert.ok(!messages.some(message => String(message).includes("自动获取 Ticket")))
  Object.assign(state.instances[0], { online: true, uin: 123456 })
  await login
})

test("取消登录回复引用原命令，失败时同样引用", async t => {
  const { adapter } = await fixture(t)
  const { TongCommand } = await import("../apps/tong.js")
  ctx.adapter = adapter
  t.after(() => {
    ctx.adapter = null
  })
  const command = new TongCommand()
  const replies = []
  command.reply = async (message, quote) => replies.push({ message, quote })
  command.e = { self_id: "stdin", user_id: "2339890945", msg: "#Tong取消登录" }
  t.mock.method(adapter, "cancelLogin", async () => {})
  await command.CancelLogin()
  assert.deepEqual(replies, [{ message: "已取消本次登录", quote: true }])
  adapter.cancelLogin.mock.restore()
  t.mock.method(adapter, "cancelLogin", async () => {
    throw new Error("当前会话没有待处理的密码登录任务")
  })
  await command.CancelLogin()
  assert.equal(replies.at(-1).quote, true)
  assert.match(replies.at(-1).message, /没有待处理/)
})

test("其他适配器掉线残留的槽位会在同步时释放，登录不再被阻塞", async t => {
  const { adapter, state } = await fixture(t)
  const row = instance({ online: true })
  state.instances.push(row)
  const stale = { adapter: { name: "ICQQ" }, sdk: { isOnline: () => false } }
  adapter.host[123456] = stale
  adapter.host.uin.push(123456)
  await adapter.guardBots([row])
  assert.notEqual(adapter.host[123456], stale)
  assert.equal(adapter.host.uin.includes(123456), false)
})

test("其他适配器正在登录或重连时不释放槽位", async t => {
  const { adapter, state } = await fixture(t)
  const row = instance({ online: true })
  state.instances.push(row)
  const other = {
    adapter: { name: "ICQQ", isConnecting: uin => uin === 123456 },
    sdk: { isOnline: () => false },
  }
  adapter.host[123456] = other
  adapter.host.uin.push(123456)
  await adapter.guardBots([row])
  assert.equal(adapter.host[123456], other)
  assert.equal(adapter.host.uin.includes(123456), true)
  await assert.rejects(adapter.ensureConnection(row), /ICQQ/)
})
test("其他适配器仍在线时保留其槽位，登录给出明确冲突提示", async t => {
  const { adapter, state } = await fixture(t)
  state.instances.push(instance())
  const other = { adapter: { name: "ICQQ" }, sdk: { isOnline: () => true } }
  adapter.host[123456] = other
  await adapter.guardBots([state.instances[0]])
  assert.equal(adapter.host[123456], other)
  await assert.rejects(adapter.ensureConnection(state.instances[0]), /ICQQ/)
})

test("槽位被删除后复用原连接恢复 OneBotv11 注册", async t => {
  const { adapter, state } = await fixture(t)
  const row = instance({ online: true })
  state.instances.push(row)
  const ws = { readyState: 1 }
  const connects = []
  adapter.host.adapter.push({
    name: "OneBotv11",
    connect: async (data, socket) => {
      connects.push([data.self_id, socket])
      adapter.host[data.self_id] = {
        adapter: { name: "OneBotv11" },
        ws: socket,
        info: { user_id: data.self_id },
      }
      if (!adapter.host.uin.includes(data.self_id)) adapter.host.uin.push(data.self_id)
    },
  })
  adapter.rememberBot(123456, { adapter: { name: "OneBotv11" }, ws })
  delete adapter.host[123456]
  adapter.host.uin.length = 0
  await adapter.guardBots([row])
  assert.equal(connects.length, 1)
  assert.equal(connects[0][0], 123456)
  assert.equal(connects[0][1], ws)
  assert.equal(adapter.host[123456].info.user_id, 123456)
  assert.deepEqual(adapter.host.uin, [123456])
  // 冷却期内不重复恢复。
  delete adapter.host[123456]
  await adapter.guardBots([row])
  assert.equal(connects.length, 1)
})

test("OneBot 注册不完整时不报成功，并在冷却后重试", async t => {
  const { adapter, state } = await fixture(t)
  const row = instance({ online: true })
  state.instances.push(row)
  const ws = { readyState: 1 }
  const connects = []
  let includeAccountInfo = false
  adapter.host.adapter.push({
    name: "OneBotv11",
    connect: async (data, socket) => {
      connects.push(data.self_id)
      adapter.host[data.self_id] = {
        adapter: { name: "OneBotv11" },
        ws: socket,
        info: includeAccountInfo ? { user_id: data.self_id } : {},
      }
      if (!adapter.host.uin.includes(data.self_id)) adapter.host.uin.push(data.self_id)
    },
  })
  adapter.rememberBot(123456, { adapter: { name: "OneBotv11" }, ws })
  await adapter.guardBots([row])
  assert.equal(connects.length, 1)
  assert.equal(
    adapter.host.logs.some(({ message }) => message.includes("QQ 123456 的 OneBotv11 注册已恢复")),
    false,
  )
  assert.equal(
    adapter.host.logs.some(({ message }) => message.includes("OneBotv11 未完成账号注册")),
    true,
  )

  includeAccountInfo = true
  adapter.restoreCooldown.set("123456", Date.now() - 60001)
  await adapter.guardBots([row])
  assert.deepEqual(connects, [123456, 123456])
  assert.equal(adapter.host[123456].info.user_id, 123456)
  assert.equal(
    adapter.host.logs.some(({ message }) => message.includes("QQ 123456 的 OneBotv11 注册已恢复")),
    true,
  )
})

test("守护只处理在线实例，不接管其他适配器在线账号", async t => {
  const { adapter } = await fixture(t)
  const connects = []
  adapter.host.adapter.push({ name: "OneBotv11", connect: async () => connects.push(1) })
  await adapter.guardBots([instance({ online: false })])
  const other = { adapter: { name: "ICQQ" }, sdk: { isOnline: () => true } }
  adapter.host[123456] = other
  await adapter.guardBots([instance({ online: true })])
  assert.equal(connects.length, 0)
  assert.equal(adapter.host[123456], other)
})

test("连接事件会记录 OneBotv11 的 WebSocket，供恢复使用", async t => {
  const { adapter } = await fixture(t)
  const ws = { readyState: 1 }
  adapter.host.emit("connect", {
    self_id: 654321,
    bot: { adapter: { name: "OneBotv11" }, ws },
  })
  assert.equal(adapter.botRefs.get("654321"), ws)
  adapter.host.emit("connect", { self_id: 123456, bot: { adapter: { name: "ICQQ" } } })
  assert.equal(adapter.botRefs.has("123456"), false)
})

function gate() {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}

test("同秒重发按每个 Bot 的本地消息 ID 配对，重复投递和跨 Bot 副本只消费一次", async t => {
  const { adapter } = await fixture(t)
  let count = 0
  adapter.loginFlow = async () => ++count
  const receive = changes => adapter.login(loginRequest(groupLogin(changes)), () => {})
  await receive({ message_id: 1 })
  await receive({ message_id: 2 })
  await receive({ message_id: 1 })
  await receive({ self_id: 654321, message_id: -10 })
  await receive({ self_id: 654321, message_id: -10 })
  await receive({ self_id: 654321, message_id: -11 })
  assert.equal(count, 2)
  await receive({ message_id: 3, time: 1800000001100 })
  await receive({ message_id: 4, time: 1800000001200 })
  await receive({ self_id: 654321, message_id: -12, time: 1800000001200 })
  await receive({ self_id: 654321, message_id: -13, time: 1800000001100 })
  assert.equal(count, 4)
  await receive({ message_id: 5, message_seq: 50, time: 1800000002 })
  await receive({ self_id: 654321, message_id: 6, message_seq: 51, time: 1800000002 })
  await receive({ self_id: 654321, message_id: 7, message_seq: 50, time: 1800000002 })
  assert.equal(count, 6)
})

test("旧验证回复不返回时，同 QQ 的新请求和其他 QQ 都能完成，旧任务不能释放新锁", { timeout: 5000 }, async t => {
  const { adapter, state } = await fixture(t, { loginTimeoutSeconds: 10 })
  state.instances.push(instance({ online: false }), instance({ id: "other", uin: 654321, online: false }))
  const entered = gate(), release = gate()
  state.onPassword = row => {
    row.state = "waiting-for-device-choice"
    state.challenge = challenge("device_choice")
  }
  const old = adapter.login(passwordRequest, () => {
    entered.resolve()
    return release.promise
  }).catch(e => e)
  await entered.promise
  const started = gate(), finish = gate()
  state.onPassword = async row => {
    if (row.uin === 123456) {
      started.resolve()
      await finish.promise
    }
    Object.assign(row, { online: true, state: "online" })
  }
  try {
    const newer = adapter.login({ ...passwordRequest, key: "second" }, () => {})
    const other = adapter.login({ ...passwordRequest, key: "other", target: "654321", uin: "654321" }, () => {})
    await started.promise
    assert.equal((await old).name, "AbortError")
    assert.equal((await other).uin, 654321)
    assert.equal(adapter.instanceLocks.get("instance-1"), adapter.loginTasks.get("second"))
    finish.resolve()
    assert.equal((await newer).uin, 123456)
    assert.equal(state.passwordStarts, 3)
    assert.equal(state.stops, 0)
    assert.equal(state.deletes, 0)
  } finally {
    finish.resolve()
    release.resolve()
  }
})

test("密码受理前拒绝验证，迟到的旧受理响应不能覆盖新验证会话", { timeout: 5000 }, async t => {
  const { adapter, state } = await fixture(t)
  state.instances.push(instance({ online: false }))
  const entered = gate(), release = gate(), prompt = gate()
  state.onPassword = async row => {
    row.state = "waiting-for-device-choice"
    state.challenge = challenge("device_choice")
    if (state.passwordStarts === 1) {
      entered.resolve()
      await release.promise
    }
  }
  const old = adapter.login(passwordRequest, () => {}).catch(e => e)
  await entered.promise
  try {
    await assert.rejects(adapter.verifyLogin(passwordRequest.key, "", () => {}), /没有待处理/)
    assert.equal(state.requests.filter(r => r.path.endsWith("/verification")).length, 0)
    const newer = adapter.login(passwordRequest, () => prompt.resolve()).catch(e => e)
    await prompt.promise
    release.resolve()
    assert.equal((await old).name, "AbortError")
    await adapter.verifyLogin(passwordRequest.key, "", () => {})
    const queries = state.requests.filter(r => r.path.endsWith("/verification"))
    assert.ok(queries.length >= 2 && queries.every(r => r.attemptId === "attempt-2"))
    await adapter.cancelLogin(passwordRequest.key)
    assert.match((await newer).message, /取消/)
  } finally {
    release.resolve()
  }
})

for (const [reason, change, error] of [
  ["核心掉线但心跳保留", state => { state.instances[0].online = false }, /已离线/],
  ["任务被其他客户端接管", state => { state.instances[0].loginAttemptId = "other" }, /替换/],
]) test(`最终 QQ 状态${reason}时不得报成功`, async t => {
  const { adapter, state } = await fixture(t)
  state.instances.push(instance({ loginAttemptId: "first", hasTickets: true }))
  const ensure = adapter.ensureConnection.bind(adapter)
  adapter.ensureConnection = async (...args) => {
    const connection = await ensure(...args)
    change(state)
    return connection
  }
  const replies = []
  await assert.rejects(adapter.login({ key: "check", target: "123456" }, reply => replies.push(reply)), error)
  assert.deepEqual(replies, [])
  assert.equal(state.deletes + state.stops, 0)
})

for (const [reason, change] of [
  ["云崽正在重启，账号尚未注册", (_, bot) => { delete bot[123456]; bot.uin.length = 0 }],
  ["只剩全局连接汇总", state => { delete state.connections[0].status.accounts }],
  ["暂时没有当前实例的连接状态", state => { state.connections[0].status.accounts[0].instanceId = "other" }],
]) test(`QQ 已在线，${reason}不影响登录成功`, async t => {
  const { adapter, state, bot } = await fixture(t)
  state.instances.push(instance({ hasTickets: true }))
  const ensure = adapter.ensureConnection.bind(adapter)
  adapter.ensureConnection = async (...args) => {
    const connection = await ensure(...args)
    change(state, bot)
    return connection
  }
  const replies = []
  assert.equal((await adapter.login({ key: "check", target: "123456" }, reply => replies.push(reply))).online, true)
  assert.deepEqual(replies, ["登录成功，共 1 个账号"])
  assert.equal(state.deletes + state.stops, 0)
})

test("指定 QQ 跨协议新建扫码必须限制账号，错号不接入、不报成功、不删除历史", async t => {
  const { adapter, state } = await fixture(t)
  const history = instance({ id: "linux", online: false, hasTickets: true })
  state.instances.push(history)
  const before = structuredClone(history), messages = []
  await assert.rejects(adapter.login({ key: "mac", target: "123456", protocol: "Mac" }, message => {
    messages.push(message)
    if (Array.isArray(message)) Object.assign(state.instances.at(-1), { online: true, uin: 654321 })
  }), /目标账号不一致/)
  assert.equal(state.instances.at(-1).profile, profiles.Mac)
  assert.equal(state.requests.find(r => r.path.endsWith("/start")).expectedUin, "123456")
  assert.deepEqual(history, before)
  assert.equal(state.connections.length, 0)
  assert.equal(state.deletes + state.stops, 0)
  assert.equal(messages.length, 1)
})

test("明确实例 ID 不换协议、不换实例，无目标扫码新建且允许其他 QQ", async t => {
  const { adapter, state } = await fixture(t)
  const id = "33333333-3333-4333-8333-333333333333"
  state.instances.push(instance({ id, online: false }))
  await assert.rejects(adapter.login({ key: "id", target: id, protocol: "Mac" }, () => {}), /协议固定/)
  state.qrStatus = 409
  await assert.rejects(adapter.login({ key: "id", target: id }, () => {}), /QR_CANCELLED/)
  assert.equal(state.creates, 0)
  assert.equal(state.requests.find(r => r.path === `/instances/${id}/start`).expectedUin, "123456")
  state.qrStatus = 200
  const result = await adapter.login({ key: "id" }, message => {
    if (Array.isArray(message)) Object.assign(state.instances.at(-1), { online: true, uin: 654321 })
  })
  assert.equal(result.uin, 654321)
  assert.equal(state.creates, 1)
  assert.equal(state.requests.find(r => r.path === `/instances/${result.id}/start`).expectedUin, null)
})

test("启动失败没有回收回执时不调用普通删除，响应丢失也不接管其他任务", async t => {
  const { adapter, api, state } = await fixture(t)
  const create = api.create.bind(api)
  api.create = async (...args) => {
    const row = await create(...args)
    delete row.cleanupId
    return row
  }
  state.startError = "CONNECT_FAILED"
  await assert.rejects(adapter.login({ key: "empty" }, () => {}), /CONNECT_FAILED/)
  state.startError = ""
  api.create = create
  const command = api.command.bind(api)
  api.command = async (...args) => {
    await command(...args)
    throw new Error("启动响应丢失")
  }
  await assert.rejects(adapter.login({ key: "lost" }, () => {}), /启动响应丢失/)
  assert.equal(state.requests.filter(r => r.method === "DELETE" || r.path.endsWith("/stop")).length, 0)
  assert.equal(state.instances.length, 2)
})


test("异步自动验证不得提交给后继登录或同次登录的新挑战", async t => {
  const { adapter, state } = await fixture(t)
  state.instances.push(instance({ online: false }))
  const ready = gate()
  state.onPassword = row => {
    row.state = "waiting-for-device-choice"
    state.challenge = challenge("device_choice")
  }
  const login = adapter.login(passwordRequest, () => ready.resolve()).catch(e => e)
  await ready.promise
  const session = adapter.verifications.get(passwordRequest.key)
  const reads = () => state.requests.filter(r => r.path.endsWith("/verification")).length
  const before = reads()
  await adapter.verifyLogin(passwordRequest.key, "设备", () => {}, { ...session }, state.challenge.id)
  assert.equal(reads(), before)
  await adapter.verifyLogin(passwordRequest.key, "设备", () => {}, session, "old-challenge")
  assert.equal(reads(), before + 1)
  assert.equal(state.requests.some(r => r.path.endsWith("/verification") && r.method === "POST"), false)
  await adapter.cancelLogin(passwordRequest.key)
  await login
})


test("连续登录失败回收每个新建临时实例，保留历史和全局 OneBot 配置", async t => {
  const { adapter, state } = await fixture(t)
  const history = instance({ id: "history", online: false, hasTickets: true })
  const connection = { id: "global", instanceId: "*", name: "保留连接" }
  state.instances.push(history)
  state.connections.push(connection)
  state.qrStatus = 409
  for (let i = 0; i < 5; i++) {
    await assert.rejects(adapter.login({ key: "repeat-failure" }, () => {}), /QR_CANCELLED/)
    assert.deepEqual(state.instances, [history])
    assert.deepEqual(state.connections, [connection])
    assert.equal(adapter.instanceLocks.size, 0)
    assert.equal(adapter.pending.size, 0)
  }
  assert.equal(state.creates, 5)
  assert.equal(state.deletes, 5)
  assert.ok(state.requests.filter(request => request.method === "DELETE").every(request => request.attemptId))
})

test("QQ 上线后 OneBot 配置写入返回错误仍报成功，保留已保存连接供后台重试", async t => {
  const { adapter, state, bot } = await fixture(t)
  state.instances.push(instance())
  state.timeout = true
  const messages = []
  const row = await adapter.login({ key: "onebot-config-failure", target: "123456" }, message => messages.push(message))
  assert.equal(row.online, true)
  assert.deepEqual(messages, ["登录成功，共 1 个账号"])
  assert.equal(state.connections.length, 1)
  assert.equal(state.deletes + state.stops, 0)
  assert.ok(bot.logs.some(log => log.level === "warn" && log.message.includes("OneBot 配置同步失败")))
  state.timeout = false
  const saved = structuredClone(state.connections)
  await adapter.syncAccounts()
  assert.deepEqual(state.connections, saved)
})
