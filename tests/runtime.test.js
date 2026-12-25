import test, { after } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import { existsSync } from "node:fs"
import YAML from "yaml"
import os from "node:os"
import path from "node:path"
import { EventEmitter } from "node:events"
import { setTimeout as delay } from "node:timers/promises"

// 此文件单独运行在测试进程中，配置读写全部放进临时目录。
const workspace = process.cwd()
const directory = await fs.mkdtemp(
  path.join(process.env.PI_SCRATCH_DIR || os.tmpdir(), "tong-config-test-"),
)
process.chdir(directory)
let hostConfig
after(async () => {
  if (hostConfig)
    await Promise.all(Object.values(hostConfig.watcher).map(watcher => watcher.close()))
  process.chdir(workspace)
  await fs.rm(directory, { recursive: true, force: true })
})

const { configPath, validateConfig, saveConfig, loadConfig } = await import("../core/config.js")
const { ctx } = await import("../core/context.js")
const { default: TongAdapter } = await import("../adapter/index.js")
const { default: TongRuntime } = await import("../core/runtime.js")
const { supportGuoba } = await import("../guoba.support.js")
globalThis.plugin = class {
  constructor(settings) {
    Object.assign(this, settings)
  }
}
const { TongCommand } = await import("../apps/tong.js")

async function until(condition) {
  const deadline = Date.now() + 6000
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("等待配置自动生效超时")
    await delay(20)
  }
}

function deferred() {
  let resolve
  const promise = new Promise(done => (resolve = done))
  return { promise, resolve }
}

async function fixture(t, input = {}) {
  t.mock.method(TongAdapter.prototype, "runSync", async () => {})
  const config = await saveConfig(input)
  const bot = Object.assign(new EventEmitter(), {
    adapter: [],
    logs: [],
    makeLog(level, message) {
      this.logs.push({ level, message })
    },
  })
  const runtime = new TongRuntime(config, bot, {})
  runtime.start(true)
  t.after(async () => {
    await runtime.close()
    ctx.config = null
  })
  return { runtime, bot, config }
}

async function commandFixture(t, online = 2) {
  t.mock.method(TongAdapter.prototype, "runSync", async () => {})
  const bot = Object.assign(new EventEmitter(), {
    adapter: [],
    stat: { online },
    makeLog() {},
  })
  const previousBot = globalThis.Bot
  globalThis.Bot = bot
  t.after(async () => {
    await ctx.runtime?.close()
    ctx.config = null
    globalThis.Bot = previousBot
  })
  await saveConfig({})
  if (!hostConfig) {
    await fs.cp(
      new URL("../../../config/default_config/", import.meta.url),
      path.join(directory, "config/default_config"),
      { recursive: true },
    )
    hostConfig = (await import("../../../lib/config/config.js")).default
  }
  return bot
}

test("旧版 TRSS 无清理接口时可初始化、重载和热更新配置，退出后释放资源", async t => {
  const bot = await commandFixture(t, 0)
  await new TongCommand().init()
  const previous = ctx.runtime
  assert.deepEqual(bot.adapter, [previous.adapter])
  assert.equal(previous.adapter.active, false)
  bot.stat.online = 2
  previous.adapter.load()
  assert.equal(previous.adapter.active, true)

  await new TongCommand().init()
  const current = ctx.runtime
  assert.notEqual(current, previous)
  assert.equal(previous.closed, true)
  assert.equal(previous.adapter.api.controller.signal.aborted, true)
  assert.deepEqual(bot.adapter, [current.adapter])
  assert.equal(current.adapter.active, true)
  assert.equal(bot.listenerCount("exit"), 2)

  await saveConfig({ permission: "admin" })
  await until(() => current.adapter.config.permission === "admin")
  assert.deepEqual(bot.adapter, [current.adapter])
  assert.equal(bot.listenerCount("exit"), 2)
  bot.emit("exit")
  await current.close()
  assert.equal(ctx.runtime, null)
  assert.equal(bot.adapter.length, 0)
  assert.equal(bot.listenerCount("exit"), 0)
})

test("新版 TRSS 继续注册清理与恢复回调，卸载及恢复后只有一个适配器", async t => {
  const bot = await commandFixture(t)
  const command = new TongCommand()
  let dispose, restore
  command.addCleanup = (cleanup, resume) => {
    dispose = cleanup
    restore = resume
  }
  await command.init()
  const runtime = ctx.runtime
  assert.equal(runtime.adapter.active, true)
  await dispose()
  assert.equal(ctx.runtime, null)
  assert.equal(bot.adapter.length, 0)
  assert.equal(bot.listenerCount("exit"), 0)
  await restore()
  assert.equal(ctx.runtime, runtime)
  assert.deepEqual(bot.adapter, [runtime.adapter])
  assert.equal(runtime.adapter.active, true)
  assert.equal(bot.listenerCount("exit"), 2)
})

test("旧版 TRSS 初始化失败后不遗留适配器和退出监听", async t => {
  const bot = await commandFixture(t)
  t.mock.method(TongAdapter.prototype, "load", () => {
    throw new Error("test-load-failure")
  })
  await assert.rejects(new TongCommand().init(), /test-load-failure/)
  assert.equal(ctx.runtime, null)
  assert.equal(bot.adapter.length, 0)
  assert.equal(bot.listenerCount("exit"), 0)
})

test("保存 YAML 自动更新权限和默认协议，保留已有 QQ、群消息回执和连接缓存", async t => {
  const { runtime, bot, config } = await fixture(t)
  const command = new TongCommand()
  const previous = runtime.adapter
  const account = { ws: { readyState: 1 } }
  bot[123456] = account
  previous.loginMessages.set("receipt", Date.now() + 300000)
  previous.connectionCache.set("global", { id: "connection", revision: 3, fingerprint: "hash" })
  await saveConfig({ ...config, permission: "all", defaultProtocol: "Mac" })
  await until(() => ctx.config.permission === "all")
  assert.equal(ctx.config.defaultProtocol, "Mac")
  assert.equal(command.rule.find(rule => rule.fnc === "Service").permission, "master")
  assert.ok(command.rule.filter(rule => rule.fnc !== "Service").every(rule => rule.permission === "all"))
  assert.equal(previous.api.controller.signal.aborted, true)
  assert.equal(runtime.adapter.active, true)
  assert.deepEqual(bot.adapter, [runtime.adapter])
  assert.equal(bot[123456], account)
  assert.deepEqual(runtime.adapter.connectionCache.get("global"), {
    id: "connection",
    revision: 3,
    fingerprint: "hash",
  })
  await runtime.adapter.login({ messageKey: "receipt", key: "duplicate" }, () => assert.fail())
  assert.equal(runtime.adapter.pending.size, 0)
})

test("错误或空白配置保留原文，缺失文件自动恢复，修复或原子替换后继续热更新", async t => {
  const { runtime, bot, config } = await fixture(t, { username: "saved-user", password: "saved-password" })
  const previous = runtime.adapter
  const warnings = () => bot.logs.filter(row => row.level === "warn").length
  for (const content of ["password: [private-secret", "", "permission: invalid"]) {
    const count = warnings()
    await fs.writeFile(configPath, content)
    await until(() => warnings() > count)
    assert.equal(runtime.adapter, previous)
    assert.equal(previous.api.controller.signal.aborted, false)
    assert.equal(await fs.readFile(configPath, "utf8"), content)
  }
  assert.ok(bot.logs.every(row => !row.message.includes("private-secret")))
  await fs.unlink(configPath)
  await until(() => existsSync(configPath))
  assert.deepEqual(await loadConfig(), config)
  assert.equal(runtime.adapter, previous)
  const replacement = path.join(directory, "replacement.yaml")
  await fs.writeFile(replacement, "permission: admin\n")
  await fs.rename(replacement, configPath)
  await until(() => ctx.config.permission === "admin")
  assert.notEqual(runtime.adapter, previous)
  // 再次替换已有文件，覆盖编辑器常用的保存方式。
  await fs.writeFile(replacement, "permission: owner\n")
  await fs.rename(replacement, configPath)
  await until(() => ctx.config.permission === "owner")
})

test("等待当前任务结束再应用最新配置，等待中的命令不能沿用收紧前的权限", async t => {
  const { runtime, config } = await fixture(t, { permission: "all" })
  const previous = runtime.adapter
  const started = deferred()
  const finish = deferred()
  const current = runtime.run(async adapter => {
    started.resolve()
    await finish.promise
    assert.equal(adapter, previous)
    assert.equal(adapter.controller.signal.aborted, false)
  })
  await started.promise
  const first = runtime.update({ ...config, defaultProtocol: "Mac" })
  await delay(0)
  const latest = runtime.update({ ...config, permission: "master", defaultProtocol: "Mac" })
  let executed = false
  const command = new TongCommand()
  const replies = []
  command.e = { isMaster: false }
  command.reply = async message => replies.push(message)
  const waiting = command.execute(() => {
    executed = true
  })
  assert.equal(ctx.config.permission, "all")
  assert.equal(runtime.adapter, previous)
  finish.resolve()
  await current
  assert.equal(await first, false)
  assert.equal(await latest, true)
  await waiting
  assert.equal(executed, false)
  assert.match(replies[0], /权限已更新/)
  assert.equal(ctx.config.permission, "master")
  assert.equal(ctx.config.defaultProtocol, "Mac")
})

test("配置不变时跳过重载，禁用后可重新启用，切换管理服务不复用旧连接缓存", async t => {
  const { runtime, config, bot } = await fixture(t)
  const previous = runtime.adapter
  assert.equal(await runtime.update({ ...config }), false)
  assert.equal(runtime.adapter, previous)
  runtime.adapter.connectionCache.set("global", { revision: 1 })
  runtime.adapter.loginMessages.set("receipt", Date.now() + 100000)
  bot[123456] = { ws: { readyState: 1 } }
  await runtime.update({ ...config, enabled: false })
  assert.equal(runtime.adapter.active, false)
  assert.equal(bot[123456].ws.readyState, 1)
  await runtime.update(config)
  assert.equal(runtime.adapter.active, true)
  assert.equal(runtime.adapter.connectionCache.size, 1)
  const active = runtime.adapter
  assert.throws(() => runtime.update({ ...config, permission: "invalid" }))
  assert.equal(runtime.adapter, active)
  await runtime.update({ ...config, baseUrl: "http://127.0.0.1:8081" })
  assert.equal(runtime.adapter.connectionCache.size, 0)
  assert.equal(runtime.adapter.loginMessages.has("receipt"), true)
  assert.equal(runtime.adapter.api.baseUrl, "http://127.0.0.1:8081/admin/api")
})

test("卸载会取消等待中的配置切换并停止文件监听，不重新注册适配器", async t => {
  const { runtime, config, bot } = await fixture(t)
  const started = deferred()
  const current = runtime.run(async adapter => {
    started.resolve()
    await new Promise(resolve =>
      adapter.controller.signal.addEventListener("abort", resolve, { once: true }),
    )
  })
  await started.promise
  const update = runtime.update({ ...config, defaultProtocol: "Mac" })
  await delay(0)
  await runtime.close()
  await current
  assert.equal(await update, false)
  assert.equal(ctx.runtime, null)
  assert.equal(bot.adapter.length, 0)
  await saveConfig({ ...config, permission: "all" })
  await delay(1500)
  assert.equal(bot.adapter.length, 0)
  assert.equal(ctx.runtime, null)
})

test("锅巴保存后自动生效，空密码和令牌保留旧值，校验失败不覆盖文件", async t => {
  const { runtime } = await fixture(t, {
    password: "test-password",
    oneBot: { accessToken: "test-token" },
    webLogin: { host: "127.0.0.1", port: 18082, accessToken: "web-token" },
  })
  const Result = {
    ok: (_, message) => ({ ok: true, message }),
    error: message => ({ ok: false, message }),
  }
  const panel = supportGuoba().configInfo
  const masked = await panel.getConfigData()
  assert.equal(masked.password, "")
  assert.equal(masked.oneBot.accessToken, "")
  assert.equal(masked.webLogin.accessToken, "")
  assert.equal(masked.webLogin.port, 18082)
  const result = await panel.setConfigData(
    {
      permission: "all",
      password: "",
      "oneBot.accessToken": "",
      "webLogin.host": "0.0.0.0",
      "webLogin.port": 18083,
      "webLogin.accessToken": "",
    },
    { Result },
  )
  assert.equal(result.ok, true)
  assert.equal(result.message, "Tong 配置 已保存")
  await until(() => runtime.adapter.config.permission === "all")
  assert.equal(runtime.adapter.config.password, "test-password")
  assert.equal(runtime.adapter.config.oneBot.accessToken, "test-token")
  assert.equal(runtime.adapter.config.webLogin.accessToken, "web-token")
  assert.equal(runtime.adapter.config.webLogin.host, "0.0.0.0")
  assert.equal(runtime.adapter.config.webLogin.port, 18083)
  const previous = await fs.readFile(configPath, "utf8")
  const invalid = await panel.setConfigData({ permission: "invalid" }, { Result })
  assert.equal(invalid.ok, false)
  assert.equal(await fs.readFile(configPath, "utf8"), previous)
  assert.equal((await loadConfig()).permission, "all")
  assert.equal(validateConfig(runtime.adapter.config).permission, "all")
})

test("锅巴可独立填写和清空 GitHub 下载与版本查询反代", async t => {
  await fixture(t)
  const panel = supportGuoba().configInfo
  const Result = { ok: () => true, error: message => assert.fail(message) }
  const proxies = { githubProxy: "https://download.example", githubApiProxy: "https://api.example/{path}" }
  assert.ok(await panel.setConfigData(proxies, { Result }))
  const saved = await panel.getConfigData()
  for (const [key, value] of Object.entries(proxies)) {
    assert.equal(panel.schemas.find(item => item.field === key).component, "Input")
    assert.equal(saved[key], value)
  }
  assert.ok(await panel.setConfigData({ githubProxy: "", githubApiProxy: "" }, { Result }))
  const cleared = await loadConfig()
  assert.equal(cleared.githubProxy, "")
  assert.equal(cleared.githubApiProxy, "")
})

test("原子保存只在完整 YAML 写好后替换，重命名失败保留旧文件并清理临时文件", async t => {
  await saveConfig({ username: "old" })
  const rename = fs.rename.bind(fs)
  const entered = deferred()
  const release = deferred()
  let temporary
  t.mock.method(fs, "rename", async (source, destination) => {
    temporary = source
    assert.equal(destination, configPath)
    assert.notEqual(source, configPath)
    assert.match(await fs.readFile(source, "utf8"), /username: new/)
    entered.resolve()
    await release.promise
    return rename(source, destination)
  })
  const saving = saveConfig({ username: "new" })
  await entered.promise
  assert.equal((await loadConfig()).username, "old")
  release.resolve()
  await saving
  assert.equal((await loadConfig()).username, "new")
  await assert.rejects(fs.access(temporary), { code: "ENOENT" })
  fs.rename.mock.restore()
  t.mock.method(fs, "rename", async () => {
    throw new Error("rename failed")
  })
  await assert.rejects(saveConfig({ username: "broken" }), /rename failed/)
  assert.equal((await loadConfig()).username, "new")
  assert.deepEqual(
    (await fs.readdir(path.dirname(configPath))).filter(name => name.endsWith(".tmp")),
    [],
  )
})

test("等待配置应用期间多次保存只追加一次最新刷新，不积压历史任务", async t => {
  const { watchConfig } = await import("../core/config.js")
  const file = path.join(directory, "burst.yaml")
  await fs.writeFile(file, "username: first\n")
  const release = deferred()
  const applied = []
  const errors = []
  const stop = watchConfig(
    async config => {
      applied.push(config.username)
      if (applied.length === 1) await release.promise
    },
    err => errors.push(err),
    { file, interval: 20, debounceMs: 5 },
  )
  t.after(() => {
    release.resolve()
    stop()
  })
  await until(() => applied.length === 1)
  for (const name of ["second", "third", "latest"]) {
    await fs.writeFile(file, `username: ${name}\n`)
    await delay(80)
  }
  assert.deepEqual(applied, ["first"])
  release.resolve()
  await until(() => applied.at(-1) === "latest")
  await delay(100)
  assert.deepEqual(applied, ["first", "latest"])
  assert.deepEqual(errors, [])
})

test("配置更新等待登录结束时，验证指令仍能推进原登录任务", async t => {
  const { runtime, config } = await fixture(t)
  const previous = runtime.adapter
  const started = deferred()
  const finish = deferred()
  t.after(() => finish.resolve())
  const login = runtime.run(async adapter => {
    adapter.pending.set("private", finish.promise)
    started.resolve()
    try {
      await finish.promise
    } finally {
      adapter.pending.delete("private")
    }
  })
  await started.promise
  const update = runtime.update({ ...config, defaultProtocol: "Mac" })
  await delay(0)
  await runtime.run(
    adapter => {
      assert.equal(adapter, previous)
      finish.resolve()
    },
    { continuation: true },
  )
  await login
  await update
  assert.notEqual(runtime.adapter, previous)
  assert.equal(runtime.adapter.config.defaultProtocol, "Mac")
})

test("配置更新等待时同会话可以继续并替换登录，其他会话仍等待且更新不打断新任务", async t => {
  const { runtime, config } = await fixture(t)
  const previous = runtime.adapter
  const started = deferred()
  const first = deferred()
  const second = deferred()
  const resumed = deferred()
  t.after(() => {
    first.resolve()
    second.resolve()
  })
  const login = runtime.run(async adapter => {
    adapter.pending.set("private", first.promise)
    started.resolve()
    await first.promise
  })
  await started.promise
  const update = runtime.update({ ...config, defaultProtocol: "Mac" })
  await delay(0)
  let otherRan = false
  const other = runtime.run(
    () => {
      otherRan = true
    },
    { continuation: "other" },
  )
  const restart = runtime.run(
    async adapter => {
      assert.equal(adapter, previous)
      first.resolve()
      adapter.pending.set("private", second.promise)
      resumed.resolve()
      await second.promise
      adapter.pending.delete("private")
    },
    { continuation: "private" },
  )
  await resumed.promise
  await login
  await delay(0)
  assert.equal(otherRan, false)
  assert.equal(runtime.adapter, previous)
  assert.equal(previous.controller.signal.aborted, false)
  second.resolve()
  await restart
  await update
  await other
  assert.equal(otherRan, true)
  assert.notEqual(runtime.adapter, previous)
})

test("配置文件缺失时生成完整默认配置", async () => {
  await fs.rm(configPath, { force: true })
  const config = await loadConfig()
  const stored = YAML.parse(await fs.readFile(configPath, "utf8"))
  assert.deepEqual(stored, config)
  assert.deepEqual(config, validateConfig({}))
  assert.equal(stored.captchaPollIntervalMs, 2500)
  assert.equal(stored.webLogin.enabled, false)
  assert.equal(stored.webLogin.host, "127.0.0.1")
  assert.equal(stored.webLogin.port, 8087)
})

test("缺失字段自动补齐写回，保留已有值、嵌套配置、注释和自定义字段，重复加载不重写", async t => {
  await fs.mkdir(path.dirname(configPath), { recursive: true })
  const source = [
    "# 用户配置注释",
    "username: user",
    "password: \"secret:# value\" # 密码注释",
    "enabled: false",
    "captchaAuto: false",
    "captchaRetry: 0",
    "captchaPollIntervalMs: 4000",
    "oneBot:",
    "  accessToken: token",
    "  name: Custom",
    "webLogin:",
    "  port: 18082 # 端口注释",
    "  allowedOrigins: []",
    "  custom: keep",
    "custom:",
    "  enabled: true",
    "",
  ].join("\n")
  await fs.writeFile(configPath, source)
  const before = YAML.parse(source)
  const config = await loadConfig()
  const completed = await fs.readFile(configPath, "utf8")
  const stored = YAML.parse(completed)
  assert.deepEqual(config, validateConfig(before))
  for (const [key, value] of Object.entries(before)) {
    if (key === "oneBot" || key === "webLogin") {
      for (const [field, nested] of Object.entries(value))
        assert.deepEqual(stored[key][field], nested)
    } else assert.deepEqual(stored[key], value)
  }
  assert.equal(stored.oneBot.connectTimeoutSeconds, 45)
  assert.equal(stored.webLogin.host, "127.0.0.1")
  for (const comment of ["用户配置注释", "密码注释", "端口注释"])
    assert.ok(completed.includes(comment))
  const write = t.mock.method(fs, "writeFile", fs.writeFile)
  await loadConfig()
  assert.equal(write.mock.callCount(), 0)
  assert.equal(await fs.readFile(configPath, "utf8"), completed)
})

test("空白、格式错误、无效值和无效嵌套对象不被自动补齐覆盖", async () => {
  for (const source of ["", "# 只有注释\n", "password: [secret", "captchaPollIntervalMs: 0\n", "oneBot: null\n", "webLogin: []\n"]) {
    await fs.writeFile(configPath, source)
    await assert.rejects(loadConfig())
    assert.equal(await fs.readFile(configPath, "utf8"), source)
  }
})

test("补齐过程中用户再次保存时重新读取，避免旧快照覆盖新配置", async t => {
  await fs.writeFile(configPath, "username: old\n")
  const writeFile = fs.writeFile.bind(fs)
  let replaced = false
  t.mock.method(fs, "writeFile", async (file, ...args) => {
    await writeFile(file, ...args)
    if (!replaced && String(file).endsWith(".tmp")) {
      replaced = true
      await writeFile(configPath, "# 新保存内容\nusername: latest\npassword: new-password\n")
    }
  })
  const config = await loadConfig()
  assert.equal(config.username, "latest")
  assert.equal(config.password, "new-password")
  const source = await fs.readFile(configPath, "utf8")
  assert.match(source, /新保存内容/)
  assert.equal(YAML.parse(source).captchaPollIntervalMs, 2500)
  assert.deepEqual((await fs.readdir(path.dirname(configPath))).filter(file => file.endsWith(".tmp")), [])
})

test("补齐写回失败保留原文件并清理临时文件，修复后可以重试", async t => {
  const source = "username: user\npassword: keep-password\n"
  await fs.writeFile(configPath, source)
  t.mock.method(fs, "rename", async () => { throw new Error("补齐写入失败") })
  await assert.rejects(loadConfig(), /补齐写入失败/)
  assert.equal(await fs.readFile(configPath, "utf8"), source)
  assert.deepEqual((await fs.readdir(path.dirname(configPath))).filter(file => file.endsWith(".tmp")), [])
  fs.rename.mock.restore()
  assert.equal((await loadConfig()).password, "keep-password")
})

test("本机托管默认关闭，安装仅限主人且保留配置注释，群消息只执行一次", async t => {
  const { runtime, config } = await fixture(t, { permission: "all", password: "saved" })
  assert.equal(config.localService, false)
  assert.equal(supportGuoba().configInfo.schemas.find(row => row.field === "localService").component, "Switch")
  await fs.appendFile(configPath, "\n# 保留备注\n")
  const actions = []
  t.mock.method(runtime.service, "run", async (action, target) => {
    actions.push(action)
    assert.equal(target.localService, true)
    runtime.service.ready = true
    return "安装成功"
  })
  const command = new TongCommand()
  const rule = command.rule.find(item => item.fnc === "Service")
  for (const action of ["安装", "启动", "停止", "重启", "更新", "服务状态"])
    assert.ok(rule.reg.test(`#Tong${action}`))
  assert.ok(!rule.reg.test("#Tong状态"))
  assert.ok(!rule.reg.test("#Tong安装 https://example.com"))
  command.e = { msg: "#Tong安装", group_id: 42, self_id: 10, user_id: 123456, time: 123, message_id: 1 }
  const replies = []
  command.reply = async text => replies.push(text)
  await command.Service()
  assert.equal(actions.length, 0)
  command.e.isMaster = true
  await command.Service()
  command.e.self_id = 11
  command.e.message_id = 2
  await command.Service()
  assert.deepEqual(actions, ["安装"])
  assert.match(replies.at(-1), /随 Yunzai 启动/)
  assert.equal(runtime.adapter.config.localService, true)
  assert.equal((await loadConfig()).password, "saved")
  assert.match(await fs.readFile(configPath, "utf8"), /# 保留备注/)
})

test("托管配置随启动、端口变化、禁用和退出生效，普通配置不拉起已手动停止的服务", async t => {
  const { runtime, bot, config } = await fixture(t)
  const events = []
  t.mock.method(runtime.service, "run", async (action, cfg) => events.push(`${action} ${cfg.baseUrl}`))
  t.mock.method(runtime.service, "close", async () => events.push("关闭"))
  const local = { ...config, localService: true }
  await runtime.update(local)
  await runtime.manageService("停止")
  await runtime.update({ ...local, username: "new" })
  assert.deepEqual(events, ["启动 http://127.0.0.1:8080", "停止 http://127.0.0.1:8080"])
  await runtime.update({ ...local, baseUrl: "localhost:9090" })
  assert.deepEqual(events.slice(-2), ["关闭", "启动 http://127.0.0.1:9090"])
  await runtime.update({ ...local, enabled: false })
  assert.equal(events.at(-1), "关闭")
  await runtime.update(local)
  bot.emit("exit")
  await runtime.close()
  assert.equal(events.at(-1), "关闭")
  runtime.start(true)
  assert.equal(events.at(-1), "启动 http://127.0.0.1:8080")
})

test("安装失败不启用托管，安装中变更配置不被覆盖", async t => {
  const { runtime, config } = await fixture(t)
  t.mock.method(runtime.service, "execute", async () => { throw new Error("校验失败") })
  await assert.rejects(runtime.manageService("安装"), /校验失败/)
  assert.equal((await loadConfig()).localService, false)
  runtime.service.execute.mock.mockImplementation(async () => saveConfig({ ...config, username: "edited" }))
  await assert.rejects(runtime.manageService("安装"), /配置发生变化/)
  assert.equal((await loadConfig()).username, "edited")
  assert.equal((await loadConfig()).localService, false)
})

test("自动更新配置默认仅通知所有主人，锅巴保存、清空及校验生效", async t => {
  const { config } = await fixture(t)
  assert.deepEqual(config.autoUpdate, {
    mode: "notify", intervalMinutes: 360, notifyIntervalSeconds: 5, targets: [],
  })
  const panel = supportGuoba().configInfo
  const Result = { ok: () => true, error: () => false }
  const targets = ["private:123456", "group:654321"]
  const saved = { mode: "update", intervalMinutes: 30, notifyIntervalSeconds: 8, targets }
  assert.ok(await panel.setConfigData({
    "autoUpdate.mode": "update",
    "autoUpdate.intervalMinutes": 30,
    "autoUpdate.notifyIntervalSeconds": 8,
    "autoUpdate.targets": [...targets, targets[0]],
  }, { Result }))
  assert.deepEqual((await loadConfig()).autoUpdate, saved)
  for (const autoUpdate of [
    { mode: "other" }, { intervalMinutes: 0 }, { targets: ["123456"] }, { targets: ["group:0"] },
    { notifyIntervalSeconds: 0 }, { notifyIntervalSeconds: 301 }, { notifyIntervalSeconds: 1.5 },
  ])
    assert.equal(await panel.setConfigData({ autoUpdate }, { Result }), false)
  assert.ok(await panel.setConfigData({ autoUpdate: { targets: [] } }, { Result }))
  assert.deepEqual((await loadConfig()).autoUpdate, { ...saved, targets: [] })
})

test("仅本机托管定时检查，热更新关闭与卸载取消定时任务", async t => {
  const { config, runtime } = await fixture(t)
  assert.equal(runtime.updateTimer, null)
  const calls = []
  t.mock.method(runtime.service, "run", async action => { calls.push(action) })
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const tick = async ms => {
    t.mock.timers.tick(ms)
    await new Promise(resolve => setImmediate(resolve))
  }
  const local = { ...config, localService: true, autoUpdate: { intervalMinutes: 3 } }
  await runtime.update(local)
  await tick(59999)
  assert.deepEqual(calls, ["启动"])
  await tick(1)
  await tick(180000)
  assert.deepEqual(calls, ["启动", "自动检查", "自动检查"])
  await runtime.update({ ...local, autoUpdate: { mode: "off" } })
  await tick(180000)
  assert.equal(runtime.updateTimer, null)
  await runtime.update(local)
  await runtime.close()
  await tick(180000)
  assert.equal(runtime.updateTimer, null)
  assert.equal(calls.length, 3)
})
