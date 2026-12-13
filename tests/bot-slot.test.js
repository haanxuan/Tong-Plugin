import test from "node:test"
import assert from "node:assert/strict"
import { adapterName, isOneBotBot, otherBotAlive, clearBotSlot } from "../core/bot-slot.js"

test("识别 OneBotv11 与其他适配器的槽位", () => {
  assert.equal(isOneBotBot({ adapter: { name: "OneBotv11" } }), true)
  assert.equal(isOneBotBot({ adapter: { name: "ICQQ" } }), false)
  assert.equal(isOneBotBot(undefined), false)
  assert.equal(adapterName({ adapter: { name: "ICQQ" } }), "ICQQ")
  assert.equal(adapterName(undefined), "")
})

test("其他适配器登录中时按在线处理，未知 WebSocket 状态不会误判离线", () => {
  const bot = {
    adapter: { isConnecting: uin => uin === 123456 },
    sdk: { isOnline: () => false },
  }
  assert.equal(otherBotAlive(bot, 123456), true)
  assert.equal(otherBotAlive(bot, 654321), false)
  assert.equal(otherBotAlive({ ws: { readyState: 1 } }), true)
  assert.equal(otherBotAlive({ ws: { readyState: 3 } }), false)
  assert.equal(otherBotAlive({ ws: {} }), null)
})

test("无法查询连接状态时返回未知，不抢占账号", () => {
  assert.equal(otherBotAlive({ adapter: { name: "Unknown" } }), null)
  assert.equal(otherBotAlive(null), null)
  assert.equal(
    otherBotAlive({
      isOnline: () => {
        throw new Error("boom")
      },
    }),
    null,
  )
})

test("清理槽位同时移除 Bot.uin 中的账号和指向它的默认账号缓存", () => {
  const uin = Object.assign([123456, 654321], { now: 123456 })
  const host = { uin }
  host[123456] = { adapter: { name: "ICQQ" } }
  assert.equal(clearBotSlot(host, 123456), true)
  assert.equal(host[123456], undefined)
  assert.deepEqual(host.uin, [654321])
  assert.equal(host.uin.now, undefined)
  assert.equal(clearBotSlot(host, 123456), false)
  assert.deepEqual(host.uin, [654321])
})

test("清理其他账号时保留仍有效的默认账号缓存", () => {
  const uin = Object.assign([123456, 654321], { now: 123456 })
  const host = { uin, 654321: { adapter: { name: "ICQQ" } } }
  assert.equal(clearBotSlot(host, 654321), true)
  assert.equal(host.uin.now, 123456)
})
