import test from "node:test"
import assert from "node:assert/strict"
import { verificationAnswer, verificationMessage } from "../core/verification.js"

const challenge = (kind, fields = {}) => ({ kind, id: "challenge-id", expiresAt: 10000, ...fields })

test("短信和账号核对保留前导零，并拒绝错误格式、过期或不匹配的操作", () => {
  assert.deepEqual(verificationAnswer(challenge("sms"), "012345", 1000), {
    kind: "sms",
    code: "012345",
  })
  assert.deepEqual(verificationAnswer(challenge("verify_uin"), "123456", 1000), {
    kind: "verify_uin",
    uin: "123456",
  })
  assert.throws(() => verificationAnswer(challenge("sms"), "12345", 1000), /当前验证步骤/)
  assert.throws(() => verificationAnswer(challenge("sms"), "012345", 10000), /过期/)
  assert.throws(() => verificationAnswer(challenge("device"), "继续", 1000), /当前验证步骤/)
  assert.throws(
    () => verificationAnswer(challenge("sms_request", { receive: false }), "收短信", 1000),
    /当前验证步骤/,
  )
})

test("短信重发、检查送达与重试受服务端冷却时间约束", () => {
  for (const [kind, field, input, answer] of [
    ["sms", "resendAt", "重发", "send_sms"],
    ["uplink_sms", "retryAt", "已发送", "check_uplink"],
    ["sms_issue", "retryAt", "重试", "retry_sms"],
  ]) {
    const current = challenge(kind, { [field]: 2000 })
    assert.throws(() => verificationAnswer(current, input, 1000), /等待 1 秒/)
    assert.deepEqual(verificationAnswer(current, input, 2000), { kind: answer })
  }
  assert.throws(() => verificationAnswer(challenge("sms_issue"), "重试", 1000), /当前验证步骤/)
})

test("滑块接受 ticket/randstr 或 JSON，只提交服务端需要的字段", () => {
  const current = challenge("captcha")
  const answer = { kind: "captcha", ticket: "test-ticket", randstr: "test-randstr" }
  assert.deepEqual(verificationAnswer(current, "test-ticket test-randstr", 1000), answer)
  assert.deepEqual(
    verificationAnswer(current, JSON.stringify({ ...answer, ignored: "value" }), 1000),
    answer,
  )
  for (const input of [
    "ticket",
    "a b c",
    '{"ticket":"terror_error","randstr":"x"}',
    '{"ticket":"x","randstr":1}',
  ])
    assert.throws(() => verificationAnswer(current, input, 1000), /当前验证步骤/)
})

test("手机和新设备验证二维码在本地生成，拒绝外部和无效验证链接", async () => {
  for (const kind of ["phone", "device"]) {
    const message = await verificationMessage(
      challenge(kind, { url: "https://accounts.qq.com/safe/verify?sig=test", device: true }),
      "123456",
    )
    assert.equal(message[1].type, "image")
    assert.deepEqual([...message[1].file.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10])
    if (kind === "device")
      assert.equal(message[0], "用原QQ 123456 扫码授权\n可用 相册扫码 长按识别")
    else assert.match(message[0], /取消登录/)
  }
  for (const url of [
    "https://qq.com.example.org/",
    "http://accounts.qq.com/",
    "https://user@accounts.qq.com/",
    "https://accounts.qq.com/safe/verify?sig=a&sig=b",
  ])
    await assert.rejects(verificationMessage(challenge("phone", { url })), /链接无效/)
})

test("主动短信提示保留原始内容和号码，无效内容只提示切换手机验证", async () => {
  const message = await verificationMessage(
    challenge("uplink_sms", { sendTo: "0012345", sms: "001 002", retryAt: 0 }),
  )
  assert.match(message, /0012345/)
  assert.match(message, /\n001 002\n/)
  const invalid = await verificationMessage(
    challenge("uplink_sms", { sendTo: "0012345", sms: "hidden\ntext", retryAt: 0 }),
  )
  assert.match(invalid, /信息不完整/)
  assert.ok(!invalid.includes("hidden"))
})
