import test from "node:test"
import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { setTimeout as delay } from "node:timers/promises"
import TongApi from "../core/api.js"
import TongAdapter from "../adapter/index.js"
import { validateConfig } from "../core/config.js"
import { connectionStatus, connectionStatusIndex } from "../core/onebot.js"

function deferred() {
  let resolve
  const promise = new Promise(done => (resolve = done))
  return { promise, resolve }
}

function apiFixture(t, fetch) {
  const api = new TongApi(validateConfig({ username: "test", password: "test" }), fetch)
  api.cookie = "tong_admin=test"
  t.after(() => api.close())
  return api
}

function adapterFixture(t, input = {}) {
  const host = Object.assign(new EventEmitter(), {
    adapter: [],
    logs: [],
    makeLog(level, message) {
      this.logs.push({ level, message })
    },
  })
  const adapter = new TongAdapter(validateConfig(input), host)
  adapter.active = true
  adapter.controller = new AbortController()
  adapter.api = { close() {} }
  host.adapter.push(adapter)
  adapter.exitHandler = () => adapter.close()
  host.on("exit", adapter.exitHandler)
  t.after(() => adapter.close())
  return { adapter, host }
}

async function flush() {
  for (let i = 0; i < 12; i++) await Promise.resolve()
}

test("两个读取端点各合并 100 次并发调用，完成后不缓存快照", async t => {
  let calls = 0
  let version = 1
  const gate = deferred()
  const api = apiFixture(t, async () => {
    calls++
    const snapshot = version
    await gate.promise
    return Response.json([{ version: snapshot }])
  })
  const results = Promise.all(
    Array.from({ length: 100 }, () => Promise.all([api.instances(), api.connections()])),
  )
  assert.equal(calls, 2)
  gate.resolve()
  assert.equal((await results).length, 100)
  assert.equal(api.reads.size, 0)
  version = 2
  assert.equal((await api.instances())[0].version, 2)
  assert.equal(calls, 3)
})

test("读取失败后释放共享请求，下一次可以恢复", async t => {
  let calls = 0
  const api = apiFixture(t, async () => {
    if (++calls === 1) throw new Error("offline")
    return Response.json([])
  })
  const results = await Promise.allSettled([api.instances(), api.instances()])
  assert.ok(results.every(result => result.status === "rejected"))
  assert.equal(calls, 1)
  assert.equal(api.reads.size, 0)
  assert.deepEqual(await api.instances(), [])
  assert.equal(calls, 2)
})

test("同一取消域合并，独立任务取消互不影响，预取消不发请求", async t => {
  let calls = 0
  const gate = deferred()
  const api = apiFixture(t, async (_, { signal }) => {
    calls++
    await Promise.race([
      gate.promise,
      new Promise((_, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
      ),
    ])
    return Response.json([])
  })
  const first = new AbortController()
  const second = new AbortController()
  const shared = [api.instances({ signal: first.signal }), api.instances({ signal: first.signal })]
  const independent = api.instances({ signal: second.signal })
  assert.equal(calls, 2)
  const rejected = Promise.allSettled(shared)
  first.abort()
  assert.ok((await rejected).every(result => result.reason.name === "AbortError"))
  gate.resolve()
  assert.deepEqual(await independent, [])
  await assert.rejects(api.instances({ signal: first.signal }), { name: "AbortError" })
  assert.equal(calls, 2)
  assert.equal(api.reads.size, 0)
})

test("写入前后隔离旧读取，旧请求结束不能删除新请求的共享记录", async t => {
  const oldGate = deferred()
  const newGate = deferred()
  let reads = 0
  const api = apiFixture(t, async (_, { method }) => {
    if (method === "POST") return Response.json({ id: "new" })
    const version = ++reads
    await (version === 1 ? oldGate : newGate).promise
    return Response.json([{ version }])
  })
  const before = api.instances()
  await api.create("new", "Linux")
  const after = api.instances()
  assert.equal(reads, 2)
  oldGate.resolve()
  assert.equal((await before)[0].version, 1)
  assert.equal(api.instances(), after)
  newGate.resolve()
  assert.equal((await after)[0].version, 2)
  assert.equal(api.reads.size, 0)
})

test("关闭 API 后延迟认证不能恢复 Cookie，也不会再发网络请求", async t => {
  const gate = deferred()
  const entered = deferred()
  let calls = 0
  const api = new TongApi(validateConfig({ username: "test", password: "test" }), async () => {
    calls++
    return {
      ok: true,
      headers: new Headers({ "set-cookie": "tong_admin=late; Path=/admin" }),
      async json() {
        entered.resolve()
        await gate.promise
        return { csrf: "late" }
      },
    }
  })
  t.after(() => api.close())
  const login = api.login()
  const rejected = assert.rejects(login, { name: "AbortError" })
  await entered.promise
  api.close()
  gate.resolve()
  await rejected
  assert.equal(api.cookie, "")
  assert.equal(api.csrf, "")
  await assert.rejects(api.instances(), { name: "AbortError" })
  assert.equal(calls, 1)
})

test("错误类型的二维码响应取消未消费的响应流", async t => {
  let cancelled = false
  const api = apiFixture(
    t,
    async () =>
      new Response(
        new ReadableStream({
          cancel() {
            cancelled = true
          },
        }),
        { headers: { "content-type": "text/html" } },
      ),
  )
  await assert.rejects(api.qr("test"), /不是 PNG/)
  assert.equal(cancelled, true)
})

test("状态索引与原查询一致，保留首个重复项、缺失项与全局状态语义", () => {
  const connection = {
    status: {
      state: "partial",
      accounts: Array.from({ length: 1000 }, (_, i) => ({
        instanceId: `instance-${i}`,
        state: i % 2 ? "error" : "connected",
      })),
    },
  }
  connection.status.accounts.push({ instanceId: "instance-0", state: "error" })
  const indexed = connectionStatusIndex(connection)
  for (const id of ["", "missing", ...connection.status.accounts.map(row => row.instanceId)])
    assert.equal(indexed(id), connectionStatus(connection, id))
  assert.equal(connectionStatusIndex(undefined)("missing"), undefined)
  const legacy = { status: { state: "connected" } }
  assert.equal(connectionStatusIndex(legacy)("id"), legacy.status)
})

test("重复卸载共享清理 Promise，清理期间不能重新加载", async t => {
  const { adapter, host } = adapterFixture(t)
  const gate = deferred()
  let closed = 0
  adapter.api.close = () => closed++
  const api = adapter.api
  adapter.pending.set(
    "login",
    gate.promise.finally(() => adapter.pending.delete("login")),
  )
  const first = adapter.close()
  const second = adapter.close()
  assert.equal(first, second)
  adapter.load()
  assert.equal(adapter.api, api)
  assert.equal(closed, 0)
  assert.equal(host.adapter.length, 0)
  gate.resolve()
  await Promise.all([first, second])
  assert.equal(closed, 1)
  assert.equal(adapter.pending.size, 0)
  assert.equal(host.listenerCount("exit"), 0)
})

test("同步故障指数退避、相同错误只记录一次，恢复后重置", async t => {
  const { adapter, host } = adapterFixture(t, { reconnectIntervalMs: 100, syncIntervalMs: 800 })
  let attempts = 0
  const times = []
  adapter.syncAccounts = async () => {
    times.push(Date.now())
    if (++attempts !== 4) throw new Error("offline")
    return []
  }
  const until = async count => {
    const deadline = Date.now() + 5000
    while (attempts < count) {
      if (Date.now() > deadline) throw new Error("等待重试超时")
      await delay(5)
    }
    await flush()
  }
  adapter.syncTask = adapter.runSync()
  await until(3)
  assert.equal(host.logs.length, 1)
  assert.ok(times[1] - times[0] >= 80)
  assert.ok(times[2] - times[1] >= 180)
  await until(4)
  assert.ok(times[3] - times[2] >= 380)
  assert.equal(adapter.syncErrors.size, 0)
  await until(5)
  assert.ok(times[4] - times[3] >= 780)
  assert.equal(host.logs.length, 2)
  await until(6)
  assert.ok(times[5] - times[4] >= 80)
  await adapter.close()
})

test("扫码接口阻塞仍受登录等待时限约束并完成清理", { timeout: 4000 }, async t => {
  const { adapter } = adapterFixture(t, { loginTimeoutSeconds: 1 })
  const row = { id: "new", profile: "linux-x64-3.2.35-54395", online: false }
  let reads = 0
  let pollSignal
  adapter.api.instances = async ({ signal }) => {
    if (++reads !== 2) return []
    pollSignal = signal
    await delay(10000, undefined, { signal })
    return [row]
  }
  adapter.api.create = async () => row
  adapter.api.command = async () => ({ loginAttemptId: "blocked-poll" })
  await assert.rejects(
    adapter.login({ key: "new" }, () => {}),
    /扫码等待超时/,
  )
  assert.equal(pollSignal.aborted, true)
  assert.equal(reads, 3)
  assert.equal(adapter.pending.size, 0)
  assert.equal(adapter.instanceLocks.size, 0)
})

test("QQ 登录成功不轮询 OneBot 状态，不等待接入超时", async t => {
  const { adapter } = adapterFixture(t, { oneBot: { connectTimeoutSeconds: 300 } })
  const row = { id: "existing", uin: 123456, online: true, profile: "linux-x64-3.2.35-54395" }
  adapter.api.instances = async () => [row]
  adapter.ensureConnection = async () => ({ status: { state: "connecting" } })
  adapter.api.connections = () => assert.fail("不能为了登录成功轮询 OneBot 状态")
  const messages = []
  assert.equal((await adapter.login({ key: "online", target: "123456" }, message => messages.push(message))).online, true)
  assert.deepEqual(messages, ["登录成功，共 1 个账号"])
})

test("QQ 已登录，配置同步期间卸载保留 AbortError 且不删除账号", async t => {
  const { adapter } = adapterFixture(t)
  const row = { id: "existing", uin: 123456, online: true, profile: "linux-x64-3.2.35-54395" }
  adapter.api.instances = async () => [row]
  adapter.api.command = () => assert.fail("不能停止已上线账号")
  adapter.api.deleteInstance = () => assert.fail("不能删除已上线账号")
  const entered = deferred()
  adapter.ensureConnection = async () => {
    entered.resolve()
    await delay(10000, undefined, { signal: adapter.controller.signal })
  }
  const waiting = adapter.login({ key: "closing", target: "123456" }, () => assert.fail("卸载后不能回复成功"))
  const rejected = assert.rejects(waiting, { name: "AbortError" })
  await entered.promise
  const closing = adapter.close()
  await rejected
  await closing
})
