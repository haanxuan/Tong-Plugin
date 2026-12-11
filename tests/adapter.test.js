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
    onConnection() {},
  }
  const server = http.createServer(async (req, res) => {
    try {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : undefined
      const path = req.url.replace(/^\/admin\/api/, "")
      state.requests.push({ path, method: req.method, body })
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
          displayName: body.displayName,
          profile: body.profile,
          uin: 0,
          nickname: "",
          online: false,
          connected: false,
          state: "stopped",
        })
        state.instances.push(row)
        return json(row)
      }
      if (path.startsWith("/instances/") && req.method === "DELETE") {
        if (state.deleteFailure) return json({ error: { code: "DELETE_FAILED" } }, 500)
        const id = decodeURIComponent(path.slice("/instances/".length))
        const index = state.instances.findIndex(row => row.id === id)
        if (index < 0) return json({ error: { code: "ACCOUNT_NOT_FOUND" } }, 404)
        state.instances.splice(index, 1)
        state.connections = state.connections.filter(row => row.instanceId !== id)
        state.deletes++
        return json({ ok: true })
      }
      if (path.endsWith("/start")) {
        state.starts++
        if (state.startError) return json({ error: { code: state.startError } }, 409)
        const row = state.instances.find(item => path === `/instances/${item.id}/start`)
        if (!row) return json({ error: { code: "ACCOUNT_NOT_FOUND" } }, 404)
        Object.assign(row, { connected: true, error: null, state: "waiting-for-scan" })
        return json(row)
      }
      if (path.endsWith("/qr")) {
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
      for (const row of state.instances) if (row.uin) bot[row.uin] = registeredBot(row.uin)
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
  assert.deepEqual(bot.uin, [])
  assert.equal(
    state.requests.some(row => row.path.startsWith("/debug/")),
    false,
  )
})

test("升级时将旧实例级连接迁移到全局配置并清理同名重复项", async t => {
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
  await adapter.syncAccounts()
  assert.equal(state.connections.length, 1)
  assert.equal(state.connections[0].id, "legacy-connection-1")
  assert.equal(state.connections[0].instanceId, "*")
  assert.equal(state.updates, 1)
  assert.equal(state.connectionDeletes, 1)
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

test("扫码默认 Linux，上线后配置 OneBot，等待核心适配器注册后报告成功", async t => {
  const { state, adapter, bot } = await fixture(t)
  let images = 0
  const messages = []
  const pending = adapter.login({ key: "scan", requesterId: "2339890945" }, message => {
    messages.push(message)
    if (Array.isArray(message)) {
      images++
      Object.assign(state.instances[0], { online: true, uin: 123456, state: "online" })
    }
  })
  await assert.rejects(
    adapter.login({ key: "scan" }, () => {}),
    /已有登录任务/,
  )
  const row = await pending
  assert.equal(row.profile, profiles.Linux)
  assert.equal(images, 1)
  assert.ok(Array.isArray(messages[0]))
  assert.equal(messages[0][0], "请使用 QQ摄像头 扫码登录")
  assert.deepEqual(messages[0][1].file, png)
  assert.match(
    row.displayName,
    /^2339890945 - [0-9]{4}\/[0-9]{1,2}\/[0-9]{1,2} [0-9]{1,2}:[0-9]{2}$/,
  )
  assert.equal(messages.length, 2)
  assert.equal(state.deletes, 0)
  assert.equal(state.connections.length, 1)
  assert.equal(bot[123456].adapter.name, "OneBotv11")
  assert.equal(messages.at(-1), "登录成功，共 1 个账号")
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

test("QQ 在线但 OneBot 未连接时不能提示接入成功", async t => {
  const { state, adapter } = await fixture(t)
  state.connected = false
  state.instances.push(instance())
  const messages = []
  await assert.rejects(
    adapter.login({ key: "not-connected", target: "123456" }, message => messages.push(message)),
    /尚未确认 Yunzai 接入/,
  )
  assert.equal(
    messages.some(message => typeof message === "string" && message.includes("登录成功")),
    false,
  )
  assert.equal(state.instances.length, 1)
  assert.equal(state.deletes, 0)
})

test("已有账号保持原协议，过滤实例白名单和其他适配器冲突", async t => {
  const { state, adapter, bot } = await fixture(t)
  state.instances.push(instance({ profile: profiles.Mac }))
  const row = await adapter.login({ key: "existing", target: "123456" }, () => {})
  assert.equal(row.profile, profiles.Mac)
  assert.equal(state.starts, 0)
  assert.equal(state.creates, 0)
  await assert.rejects(
    adapter.login({ key: "protocol", target: "123456", protocol: "Linux" }, () => {}),
    /跨协议/,
  )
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
  await adapter.close()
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

test("扫码已登录但 OneBot 未接入时保留成功实例", async t => {
  const { state, adapter } = await fixture(t)
  state.connected = false
  await assert.rejects(
    adapter.login({ key: "ws-timeout" }, message => {
      if (Array.isArray(message)) Object.assign(state.instances[0], { online: true, uin: 123456 })
    }),
    err => err.qqLoggedIn === true && err.message.includes("尚未确认 Yunzai 接入"),
  )
  assert.equal(state.instances.length, 1)
  assert.equal(state.instances[0].online, true)
  assert.equal(state.deletes, 0)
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
    assert.deepEqual(replies[0].message, ["请使用 QQ摄像头 扫码登录", { type: "image", file: png }])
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

test("账号统计接口不可用时引用回复登录成功，保留成功账号", async t => {
  const { state, adapter } = await fixture(t)
  state.instances.push(instance())
  const originalWait = adapter.waitForOneBot.bind(adapter)
  adapter.waitForOneBot = async (...args) => {
    await originalWait(...args)
    adapter.api.instances = async () => {
      throw new Error("统计失败")
    }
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
    assert.deepEqual(replies, [{ message: "登录成功", quote: true }])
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

test("扫码期间同一人在群里再次发命令，仅提示一次已有任务且不创建新实例", async t => {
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
  const next = await loginCommand(groupLogin({ self_id: 654321, time: 1800000001 }), replies)
  const copy = await loginCommand(groupLogin({ self_id: 789012, time: 1800000001 }), replies)
  await Promise.all([next.Login(), copy.Login()])
  assert.equal(state.creates, 1)
  assert.equal(replies.filter(reply => String(reply.message).includes("已有登录任务")).length, 1)
  Object.assign(state.instances[0], { online: true, uin: 789012 })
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
