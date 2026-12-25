import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import fs from "node:fs/promises"
import { createServer } from "node:net"
import os from "node:os"
import path from "node:path"
import TongApi from "../core/api.js"
import { validateConfig } from "../core/config.js"
import { executable, installedVersion, installRelease, releaseName } from "../core/release.js"
import TongService from "../core/service.js"

const bot = { makeLog() {} }
const windows = process.platform === "win32"
const supported = ["linux", "win32"].includes(process.platform) && process.arch === "x64"

async function directory(t) {
  const root = await fs.mkdtemp(path.join(process.env.PI_SCRATCH_DIR || os.tmpdir(), "tong-test-"))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  return root
}

async function program(dir) {
  await fs.mkdir(path.join(dir, "web/dist"), { recursive: true })
  await fs.writeFile(path.join(dir, "web/dist/index.html"), "测试管理页")
  await fs.writeFile(path.join(dir, executable), "测试服务")
  await fs.writeFile(
    path.join(dir, windows ? "tong-media-tool.exe" : "tong-media-tool"),
    "媒体工具",
  )
}

async function listen() {
  const server = createServer()
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve))
  const config = validateConfig({
    localService: true,
    baseUrl: `127.0.0.1:${server.address().port}`,
  })
  return { config, close: () => new Promise(resolve => server.close(resolve)) }
}

test("本机仅支持回环 HTTP 和官方平台，外部服务仍可使用远程地址", () => {
  assert.equal(releaseName("linux", "x64"), "tong-bot-linux-x86_64.tar.gz")
  assert.equal(releaseName("win32", "x64"), "tong-bot-windows-x86_64.zip")
  assert.throws(() => releaseName("linux", "arm64"), /外部服务/)
  assert.throws(() => validateConfig({ localService: "true" }), /布尔/)
  for (const baseUrl of [
    "https://127.0.0.1",
    "example.org",
    "0.0.0.0",
    "localhost:0",
    "localhost/admin",
  ])
    assert.throws(() => validateConfig({ localService: true, baseUrl }), /本机托管/)
  assert.equal(validateConfig({ baseUrl: "https://example.org" }).localService, false)
})

test("端口占用不接管外部进程，托管未就绪时不发送管理凭据", async t => {
  const { config, close } = await listen()
  t.after(close)
  const service = new TongService(bot, await directory(t), () => assert.fail("不应启动进程"))
  const api = new TongApi(
    { ...config, username: "user", password: "pass" },
    () => assert.fail(),
    service,
  )
  await assert.rejects(service.run("启动", config), /端口/)
  await assert.rejects(api.instances(), /尚未就绪/)
  assert.equal(api.nextLoginAt, 0)
  await assert.rejects(service.run("停止", { localService: false }), /未开启/)
  assert.equal(service.child, null)
  api.close()
})

test("GitHub 加速默认关闭，不接受错误地址或未知占位符", () => {
  assert.equal(validateConfig().githubProxy, "")
  assert.equal(validateConfig().githubApiProxy, "")
  assert.equal(validateConfig({ githubProxy: "  " }).githubProxy, "")
  for (const value of [
    true,
    "mirror.example",
    "file:///tmp",
    "https://user:pw@mirror.example",
    "https://mirror.example/{other}",
  ])
    assert.throws(() => validateConfig({ githubProxy: value }), /githubProxy/)
  assert.throws(
    () => validateConfig({ githubApiProxy: "https://mirror.example/#token" }),
    /githubApiProxy/,
  )
})

test(
  "安装和更新分别支持下载前缀、替换域名与独立 API 反代，仍校验发布包",
  { skip: !supported },
  async t => {
    const root = await directory(t)
    const service = new TongService(bot, root)
    const { config, close } = await listen()
    await close()
    const name = releaseName()
    const api = "https://api.github.com/repos/Tong068/Tong.Bot/releases/latest"
    const file = `Tong068/Tong.Bot/releases/download/v2.0.0/${name}`
    const requests = []
    t.mock.method(globalThis, "fetch", async url => {
      requests.push(url)
      if (url.endsWith("/releases/latest"))
        return Response.json({
          tag_name: "v2.0.0",
          assets: [{ name, size: 1, digest: `sha256:${"0".repeat(64)}` }],
        })
      return new Response("x")
    })
    const run = async (action, proxies, expected) => {
      await assert.rejects(
        service.run(action, validateConfig({ ...config, ...proxies })),
        /校验失败/,
      )
      assert.deepEqual(requests.splice(0), expected)
    }
    await run("安装", { githubProxy: " https://mirror.example/gh/ " }, [
      api,
      `https://mirror.example/gh/https://github.com/${file}`,
    ])
    await program(path.join(root, "app"))
    await fs.writeFile(path.join(root, "app/.version"), "v1.0.0")
    await run(
      "更新",
      { githubProxy: "https://mirror.example/{path}", githubApiProxy: "https://api.example/{url}" },
      [`https://api.example/${api}`, `https://mirror.example/${file}`],
    )
    await run("更新", { githubApiProxy: "http://localhost:8081/api/{path}" }, [
      "http://localhost:8081/api/repos/Tong068/Tong.Bot/releases/latest",
      `https://github.com/${file}`,
    ])
    await run("更新", {}, [api, `https://github.com/${file}`])
    assert.equal(await installedVersion(root), "v1.0.0")
  },
)

async function mockReleases(t, dir) {
  const name = releaseName()
  const prefix = name.replace(/\.(zip|tar\.gz)$/, "")
  await program(path.join(dir, prefix))
  const tar = windows ? path.join(process.env.SystemRoot, "System32", "tar.exe") : "tar"
  execFileSync(tar, ["-a", "-cf", name, prefix], { cwd: dir, windowsHide: true })
  const bytes = await fs.readFile(path.join(dir, name))
  const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`
  const asset = { name, size: bytes.length, digest }
  const release = { tag_name: "v1.0.0", assets: [asset] }
  t.mock.method(globalThis, "fetch", async url => {
    if (url === "https://api.github.com/repos/Tong068/Tong.Bot/releases/latest")
      return Response.json(release)
    assert.equal(
      url,
      `https://github.com/Tong068/Tong.Bot/releases/download/${release.tag_name}/${name}`,
    )
    return new Response(bytes)
  })
  return { release, asset, digest }
}

test(
  "官方布局解压、校验失败不切换、启动失败回滚、正常更新保留私有数据",
  { skip: !supported },
  async t => {
    const dir = await directory(t)
    const root = path.join(dir, "data/TongBot")
    const { release, asset, digest } = await mockReleases(t, dir)
    const signal = new AbortController().signal
    assert.equal(await installRelease(root, null, signal), "v1.0.0")
    assert.equal(await installedVersion(root), "v1.0.0")
    await fs.mkdir(path.join(root, ".private"))
    const data = path.join(root, ".private", "test")
    await fs.writeFile(data, "保留")
    let stops = 0
    const update = start => installRelease(root, "v1.0.0", signal, { stop: () => stops++, start })
    await update()
    release.tag_name = "v2.0.0"
    asset.digest = `sha256:${"0".repeat(64)}`
    await assert.rejects(update(), /校验失败/)
    assert.equal(stops, 0)
    asset.digest = digest
    await assert.rejects(
      update(() => {
        throw new Error("启动失败")
      }),
      /启动失败/,
    )
    assert.equal(await installedVersion(root), "v1.0.0")
    await update()
    assert.equal(stops, 2)
    assert.equal(await installedVersion(root), "v2.0.0")
    assert.equal(await fs.readFile(data, "utf8"), "保留")
    assert.deepEqual((await fs.readdir(root)).sort(), [".private", "app"])
  },
)

function noticeClock(t) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] })
  t.mock.method(performance, "now", () => Date.now())
  return async ms => {
    t.mock.timers.tick(ms)
    await new Promise(resolve => setImmediate(resolve))
  }
}

test(
  "自动检查按在线主人去重串行通知，指定私聊和群聊后不降级、不重复发",
  { skip: !supported },
  async t => {
    const root = await directory(t)
    await program(path.join(root, "app"))
    await fs.writeFile(path.join(root, "app/.version"), "v0.1.9")
    let version = "v0.1.8"
    const messages = []
    const tick = noticeClock(t)
    const service = new TongService(
      {
        makeLog() {},
        uin: [11, "22"],
        sendFriendMsg(bot, id, text) {
          messages.push(["private", id, bot, text])
          return true
        },
        sendGroupMsg(bot, id, text) {
          messages.push(["group", id, bot, text])
          return true
        },
      },
      root,
    )
    t.mock.method(service.notice, "getMasters", async () => ({
      11: ["111111"], 22: ["111111", "222222"], 33: ["333333"],
    }))
    const fetch = t.mock.method(globalThis, "fetch", async url => {
      assert.equal(url, "https://api.example/repos/Tong068/Tong.Bot/releases/latest")
      return Response.json({ tag_name: version, assets: [{ name: releaseName() }] })
    })
    const check = autoUpdate =>
      service.run(
        "自动检查",
        validateConfig({
          localService: true,
          githubApiProxy: "https://api.example/{path}",
          autoUpdate,
        }),
      )
    await check({ mode: "off" })
    assert.equal(fetch.mock.callCount(), 0)
    await check()
    assert.equal(messages.length, 0)
    version = "v0.1.10"
    await check()
    await check()
    await tick(4999)
    assert.equal(messages.length, 1)
    assert.match(messages[0][3], /v0.1.9 → v0.1.10/)
    await tick(1)
    await service.notice.queue
    assert.deepEqual(messages.map(row => row.slice(0, 3)), [
      ["private", "111111", "11"],
      ["private", "222222", "22"],
    ])
    const targets = ["private:123456", "group:123456", "private:123456"]
    await check({ targets })
    await check({ targets })
    await tick(5000)
    await tick(5000)
    await service.notice.queue
    assert.deepEqual(messages.slice(2).map(row => row.slice(0, 3)), [
      ["private", "123456", null],
      ["group", "123456", null],
    ])
    version = "v0.2.0"
    await check({ targets })
    await tick(5000)
    await tick(5000)
    await service.notice.queue
    assert.equal(messages.length, 6)
    assert.equal(await installedVersion(root), "v0.1.9")
    assert.equal(await installedVersion(root, "pending"), null)
  },
)

test("慢发送结束后才计时，失败也要等满间隔，重叠检查只重试失败目标", async t => {
  const tick = noticeClock(t)
  const calls = []
  let finish
  const service = new TongService({
    makeLog() {},
    sendFriendMsg() {
      calls.push(["私聊", performance.now()])
      return new Promise(resolve => { finish = resolve })
    },
    sendGroupMsg() {
      calls.push(["群聊", performance.now()])
      if (calls.length === 2) throw new Error("发送失败")
      return true
    },
  })
  const { autoUpdate } = validateConfig({
    autoUpdate: { targets: ["private:123456", "group:654321"], notifyIntervalSeconds: 2 },
  })
  const first = service.notice.announce("v1", "v2", autoUpdate)
  const second = service.notice.announce("v1", "v2", autoUpdate)
  await tick(0)
  await tick(5000)
  assert.deepEqual(calls, [["私聊", 0]])
  finish(true)
  await tick(0)
  await tick(1999)
  assert.equal(calls.length, 1)
  await tick(1)
  await first
  await tick(1999)
  assert.equal(calls.length, 2)
  await tick(1)
  await second
  assert.deepEqual(calls, [["私聊", 0], ["群聊", 7000], ["群聊", 9000]])
})

test("关闭服务立即取消间隔等待和后续批次，不再向剩余目标发送", async t => {
  const tick = noticeClock(t)
  const sendGroupMsg = t.mock.fn(() => true)
  const service = new TongService({ ...bot, sendGroupMsg })
  const { autoUpdate } = validateConfig({ autoUpdate: { targets: ["group:11", "group:22"] } })
  service.notice.announce("v1", "v2", autoUpdate)
  service.notice.announce("v2", "v3", autoUpdate)
  await tick(0)
  assert.equal(sendGroupMsg.mock.callCount(), 1)
  await service.close()
  await tick(10000)
  assert.equal(sendGroupMsg.mock.callCount(), 1)
})

test(
  "延迟更新不动当前服务，离线重启切换新版本，立即更新仅重启原本运行的服务",
  { skip: !supported },
  async t => {
    const dir = await directory(t)
    const root = path.join(dir, "TongBot")
    const { release } = await mockReleases(t, dir)
    const service = new TongService(bot, root)
    t.mock.method(service.notice, "announce", async () => {})
    const cfg = mode => validateConfig({ localService: true, autoUpdate: { mode } })
    await installRelease(root, null, new AbortController().signal)
    const events = []
    t.mock.method(service, "stop", async () => {
      events.push("停止")
      service.ready = false
      service.child = null
    })
    t.mock.method(service, "launch", async () => {
      const version = await installedVersion(root)
      events.push(version)
      if (version === "v4.0.0") throw new Error("新版不可用")
      service.ready = true
      service.child = { pid: 123 }
    })
    await service.run("启动", cfg("update"))
    const old = service.child
    release.tag_name = "v2.0.0"
    await service.run("自动检查", cfg("update"))
    await service.run("自动检查", cfg("update"))
    assert.equal(service.child, old)
    assert.equal(await installedVersion(root), "v1.0.0")
    assert.match(await service.status(cfg("update")), /待生效版本：v2.0.0/)
    const calls = globalThis.fetch.mock.callCount()
    await service.run("重启", cfg("update"))
    assert.equal(globalThis.fetch.mock.callCount(), calls)
    assert.deepEqual(events, ["v1.0.0", "停止", "v2.0.0"])
    assert.equal(await installedVersion(root, "pending"), null)
    release.tag_name = "v3.0.0"
    await service.run("自动检查", cfg("restart"))
    assert.deepEqual(events.slice(-2), ["停止", "v3.0.0"])
    release.tag_name = "v4.0.0"
    await assert.rejects(service.run("自动检查", cfg("restart")), /新版不可用/)
    assert.deepEqual(events.slice(-3), ["停止", "v4.0.0", "v3.0.0"])
    assert.equal(await installedVersion(root), "v3.0.0")
    await service.run("自动检查", cfg("update"))
    await service.run("重启", cfg("update"))
    assert.deepEqual(events.slice(-3), ["停止", "v4.0.0", "v3.0.0"])
    await service.run("停止", cfg("restart"))
    release.tag_name = "v5.0.0"
    await service.run("自动检查", cfg("restart"))
    assert.equal(await installedVersion(root), "v5.0.0")
    assert.equal(service.ready, false)
  },
)

test("托管进程就绪、重复启动、重启、退出，只回收自己的锁", async t => {
  const root = await directory(t)
  const app = path.join(root, "app")
  await program(app)
  await fs.writeFile(path.join(app, ".version"), "v1.0.0")
  const { config, close } = await listen()
  await close()
  const baseline = process.listenerCount("exit")
  const service = new TongService(bot, root, (file, args, options) => {
    assert.equal(file, path.join(app, executable))
    assert.equal(options.cwd, app)
    assert.equal(args[args.indexOf("--data-dir") + 1], root)
    assert.equal(args[args.indexOf("--ui-dir") + 1], path.join(app, "web/dist"))
    assert.equal(args[args.indexOf("--host") + 1], "127.0.0.1")
    const script = `require('node:http').createServer((req, res) => {
      res.writeHead(req.url === '/healthz' ? 200 : 404); res.end()
    }).listen(Number(process.argv[1]), '127.0.0.1')`
    return spawn(process.execPath, ["-e", script, args[args.indexOf("--port") + 1]], options)
  })
  t.after(() => service.close())
  const starting = service.run("启动", config)
  await assert.rejects(service.run("重启", config), /操作中/)
  await starting
  const child = service.child
  await service.run("启动", config)
  assert.equal(service.child, child)
  assert.match(await service.run("服务状态", config), /运行中/)
  const accounts = path.join(root, ".private/tong-client/accounts")
  const lock = async (dir, pid) => {
    const file = path.join(dir, "owner.lock")
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(file, JSON.stringify({ owner: randomUUID(), pid }))
    return file
  }
  const main = await lock(accounts, child.pid)
  const own = await lock(path.join(accounts, randomUUID()), child.pid)
  const other = await lock(path.join(accounts, randomUUID()), process.pid)
  await service.run("重启", config)
  assert.notEqual(service.child, child)
  await assert.rejects(fs.access(main), { code: "ENOENT" })
  await assert.rejects(fs.access(own), { code: "ENOENT" })
  await fs.access(other)
  await service.run("停止", config)
  assert.equal(service.ready, false)
  assert.equal(service.child, null)
  assert.equal(process.listenerCount("exit"), baseline)
})

test("卸载会取消下载，不留下后台任务", { skip: !supported }, async t => {
  const root = await directory(t)
  const { config, close } = await listen()
  await close()
  const service = new TongService(bot, root)
  let started
  const downloading = new Promise(resolve => {
    started = resolve
  })
  t.mock.method(
    globalThis,
    "fetch",
    (_, { signal }) =>
      new Promise((_, reject) => {
        started()
        signal.addEventListener("abort", () => reject(signal.reason), { once: true })
      }),
  )
  const operation = assert.rejects(service.run("安装", config), { name: "AbortError" })
  await downloading
  await service.close()
  await operation
  assert.equal(service.pending, null)
  assert.deepEqual(await fs.readdir(root), [])
})
