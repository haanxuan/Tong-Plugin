import test from "node:test"
import assert from "node:assert/strict"
import { setTimeout as delay } from "node:timers/promises"
import TongAdapter from "../adapter/index.js"
import { validateConfig } from "../core/config.js"
import { supportGuoba } from "../guoba.support.js"

test("自动 Ticket 轮询间隔默认 2500ms，支持自定义且独立于登录状态轮询", () => {
  assert.equal(validateConfig({}).captchaPollIntervalMs, 2500)
  assert.equal(validateConfig({ pollIntervalMs: 100 }).captchaPollIntervalMs, 2500)
  assert.equal(validateConfig({ captchaPollIntervalMs: 5000 }).captchaPollIntervalMs, 5000)
  for (const value of [100, 3600000])
    assert.equal(validateConfig({ captchaPollIntervalMs: value }).captchaPollIntervalMs, value)
  for (const value of [0, 99, 3600001, 2500.5, "2500", null, true])
    assert.throws(() => validateConfig({ captchaPollIntervalMs: value }), /captchaPollIntervalMs/)

  const schema = supportGuoba().configInfo.schemas.find(row => row.field === "captchaPollIntervalMs")
  assert.equal(schema.component, "InputNumber")
  assert.deepEqual(schema.componentProps, { min: 100, max: 3600000, precision: 0 })
  assert.match(schema.bottomHelpMessage, /2500/)
})

test("自动 Ticket 查询按默认间隔及自定义间隔等待，网络重试沿用相同配置", async t => {
  for (const [name, input, interval, failFirst] of [
    ["默认间隔", {}, 2500, false],
    ["自定义正常轮询", { captchaPollIntervalMs: 180 }, 180, false],
    ["自定义网络重试", { captchaPollIntervalMs: 120 }, 120, true],
  ]) {
    await t.test(name, async t => {
      const config = validateConfig({ pollIntervalMs: 100, ...input })
      const adapter = new TongAdapter(config, {})
      const controller = new AbortController()
      t.after(() => controller.abort())
      const timestamps = []
      const submitted = []
      adapter.fetch = async () => {
        timestamps.push(performance.now())
        if (timestamps.length === 1) {
          if (failFirst) throw new Error("临时网络故障")
          return { ok: true, json: async () => ({ status: "0" }) }
        }
        return { ok: true, json: async () => ({ status: "0", ticket: "ticket", randstr: "randstr" }) }
      }
      adapter.verifyLogin = async (...args) => submitted.push(args.slice(0, 2))
      const session = { key: "poll-test", uin: "123456", send: async () => {} }
      const challenge = {
        id: "challenge", kind: "captcha", expiresAt: Date.now() + 10000,
        url: "https://ti.qq.com/safe/tools/captcha/sms-verify-login?uin=123456",
      }
      adapter.watchCaptcha(session, challenge, controller.signal)
      await session.captcha.promise
      assert.equal(timestamps.length, 2)
      assert.ok(timestamps[1] - timestamps[0] >= interval - 10, `请求间隔应不少于 ${interval}ms`)
      assert.deepEqual(submitted, [["poll-test", "ticket randstr"]])
    })
  }
})

test("较长 Ticket 轮询等待可立即取消，不继续发送请求", async t => {
  const adapter = new TongAdapter(validateConfig({ captchaPollIntervalMs: 30000 }), {})
  const controller = new AbortController()
  t.after(() => controller.abort())
  let requests = 0
  adapter.fetch = async () => {
    requests++
    return { ok: true, json: async () => ({ status: "0" }) }
  }
  const session = { key: "cancel-test", uin: "123456", send: async () => {} }
  adapter.watchCaptcha(session, {
    id: "challenge", kind: "captcha", expiresAt: Date.now() + 60000,
    url: "https://ti.qq.com/safe/tools/captcha/sms-verify-login?uin=123456",
  }, controller.signal)
  const task = session.captcha.promise
  await delay(20)
  session.captcha = null
  controller.abort()
  const started = performance.now()
  // 保留任务引用，确认取消不会等待完整的 30 秒轮询间隔。
  await task
  assert.ok(performance.now() - started < 1000)
  assert.equal(requests, 1)
})
