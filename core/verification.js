import QRCode from "qrcode"

export function parsePasswordLogin(text) {
  // 兼容中文冒号，统一按英文冒号解析。
  const input = String(text)
    .replace(/^#(?:QQ|Tong)登录\s*/i, "")
    .replaceAll("：", ":")
  const match = input.match(
    /^(?:(Linux|Mac|macos|linux-x64-3\.2\.35-54395|macos-x64-7\.0\.3-54395)\s+)?([1-9][0-9]{3,9}):([^:]+)$/i,
  )
  if (!match) throw new Error("格式：#QQ登录 QQ号:密码")
  const [, protocol, uin, password] = match
  if (password.includes("\0") || Buffer.byteLength(password) > 256)
    throw new Error("QQ 密码必须为 1～256 个 UTF-8 字节且不含空字符")
  return { protocol, uin, password, target: uin }
}

export function trustedUrl(value) {
  try {
    if (typeof value !== "string" || value.length > 8192 || /[\x00-\x1f\x7f]/.test(value))
      return null
    const url = new URL(value)
    return url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      !url.port &&
      url.hostname.endsWith(".qq.com")
      ? url
      : null
  } catch {
    return null
  }
}

function verifiedQrUrl(challenge) {
  const url = trustedUrl(challenge?.url)
  const pathname = url?.pathname.replace(/\/+$/, "")
  if (
    !url ||
    url.href.length > 2953 ||
    (challenge.kind === "phone" &&
      (url.hostname !== "accounts.qq.com" ||
        ![
          "/safe/verify",
          "/safe/up/sms/verify",
          "/safe/uin/up/sms/verify",
          "/safe/phone/verify",
        ].includes(pathname) ||
        !url.searchParams.get("sig") ||
        url.searchParams.getAll("sig").length !== 1))
  )
    throw new Error("QQ 手机验证链接无效，请重新登录")
  return url
}

function validUplinkSms(challenge) {
  return (
    typeof challenge?.sendTo === "string" &&
    /^\+?[0-9]{3,32}$/.test(challenge.sendTo) &&
    typeof challenge?.sms === "string" &&
    Boolean(challenge.sms.trim()) &&
    Buffer.byteLength(challenge.sms) <= 4096 &&
    !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(challenge.sms)
  )
}
const phoneKinds = ["sms_request", "sms_issue", "verify_uin", "uplink_sms", "sms"]
const actions = {
  手机: "phone",
  设备: "device",
  继续: "continue",
  发短信: "request_uplink",
  收短信: "send_sms",
  重发: "send_sms",
  重试: "retry_sms",
  已发送: "check_uplink",
}

export function verificationAnswer(challenge, input, now = Date.now()) {
  if (now >= challenge.expiresAt) throw new Error("本次验证已过期，请重新登录")
  const text = String(input).trim()
  const kind = actions[text]
  const allowed = []
  if (phoneKinds.includes(challenge.kind) || challenge.kind === "device_choice")
    allowed.push("phone")
  if (challenge.kind === "device_choice" || (challenge.kind === "phone" && challenge.device))
    allowed.push("device")
  if (challenge.kind === "phone") allowed.push("continue")
  if (challenge.kind === "sms_request") {
    if (challenge.uplink) allowed.push("request_uplink")
    if (challenge.receive) allowed.push("send_sms")
  }
  if (challenge.kind === "sms") allowed.push("send_sms")
  if (challenge.kind === "sms_issue" && challenge.retryAt !== undefined) allowed.push("retry_sms")
  if (challenge.kind === "uplink_sms") allowed.push("check_uplink")
  if (kind && allowed.includes(kind)) {
    const at =
      kind === "send_sms"
        ? challenge.resendAt
        : ["retry_sms", "check_uplink"].includes(kind)
          ? challenge.retryAt
          : 0
    if (at > now) throw new Error(`请等待 ${Math.ceil((at - now) / 1000)} 秒后再试`)
    return { kind }
  }
  if (challenge.kind === "sms" && /^[0-9]{6}$/.test(text)) return { kind: "sms", code: text }
  if (challenge.kind === "verify_uin" && /^[1-9][0-9]{3,9}$/.test(text))
    return { kind: "verify_uin", uin: text }
  if (challenge.kind === "captcha") {
    let result
    try {
      result = JSON.parse(text)
    } catch {
      const parts = text.split(/\s+/)
      if (parts.length === 2) result = { ticket: parts[0], randstr: parts[1] }
    }
    if (
      typeof result?.ticket === "string" &&
      result.ticket &&
      result.ticket.length <= 8192 &&
      !result.ticket.startsWith("terror_") &&
      typeof result.randstr === "string" &&
      result.randstr &&
      result.randstr.length <= 256
    )
      return { kind: "captcha", ticket: result.ticket, randstr: result.randstr }
  }
  throw new Error("输入不适用于当前验证步骤，请按上一条提示操作，或发送 #Tong验证 查看当前步骤")
}

export async function verificationMessage(challenge, uin) {
  let text
  const command = value => `#Tong验证 ${value}`
  switch (challenge.kind) {
    case "captcha": {
      const url = trustedUrl(challenge.url)
      if (!url) throw new Error("QQ 验证链接无效，请重新登录")
      text = `请在手机上打开验证页完成滑块或点选：\n${url.href}\n验证通过会自动继续登录；仍被要求填写时，发送 ${command("ticket randstr")} 或包含 ticket、randstr 的 JSON。\n无法完成时，可在 Tong.Bot 管理台处理本次验证。`
      break
    }
    case "device_choice":
      return `推荐：${command("设备")}\n备用：${command("手机")}\n放弃：#Tong取消登录`
    case "sms_request":
      text = [
        `请用绑定手机${challenge.phoneNum ? ` ${challenge.phoneNum}` : ""}验证。`,
        challenge.uplink && `主动发送短信：${command("发短信")}`,
        challenge.receive && `获取验证码：${command("收短信")}`,
        `改用手机 QQ：${command("手机")}`,
      ]
        .filter(Boolean)
        .join("\n")
      break
    case "verify_uin":
      text = `请再次核对本次登录的 QQ 号：${command("QQ号")}\n改用手机 QQ：${command("手机")}`
      break
    case "sms":
      text = [
        challenge.invalid && "短信验证码不正确，请重新输入。",
        `请输入绑定手机${challenge.phoneNum ? ` ${challenge.phoneNum}` : ""}收到的 6 位验证码：${command("012345")}`,
        `重新发送：${command("重发")}（${Math.max(0, Math.ceil((challenge.resendAt - Date.now()) / 1000))} 秒后可用）`,
        `改用手机 QQ：${command("手机")}`,
      ]
        .filter(Boolean)
        .join("\n")
      break
    case "uplink_sms":
      if (!validUplinkSms(challenge))
        return `短信信息不完整，请发送 ${command("手机")} 改用手机 QQ 验证`
      text = `请用绑定手机${challenge.phoneNum ? ` ${challenge.phoneNum}` : ""}主动发送短信。\n收件号码：${challenge.sendTo}\n短信内容（保留空格和前导零）：\n${challenge.sms}\n发送后：${command("已发送")}\n改用手机 QQ：${command("手机")}`
      if (challenge.retryAt > Date.now())
        text += `\n${Math.ceil((challenge.retryAt - Date.now()) / 1000)} 秒后可检查送达结果`
      break
    case "sms_issue":
      text = `QQ 暂未完成短信验证（返回码 ${challenge.remoteCode}）。\n改用手机 QQ：${command("手机")}`
      if (challenge.retryAt !== undefined)
        text += `\n${Math.max(0, Math.ceil((challenge.retryAt - Date.now()) / 1000))} 秒后可发送 ${command("重试")}`
      break
    case "phone":
    case "device": {
      const url = verifiedQrUrl(challenge)
      text =
        challenge.kind === "device"
          ? `用原QQ${uin ? ` ${uin}` : ""} 扫码授权\n可用 相册扫码 长按识别`
          : `请用手机 QQ 扫码，按安全页提示完成验证后发送 ${command("继续")}`
      if (challenge.kind === "phone" && challenge.device)
        text += `\n改用新设备确认：${command("设备")}`
      return [
        challenge.kind === "device" ? text : `${text}\n取消本次登录：#Tong取消登录`,
        { type: "image", file: await QRCode.toBuffer(url.href, { width: 320, margin: 4 }) },
      ]
    }
    default:
      text = "当前验证步骤暂不支持，请在 Tong.Bot 管理台完成验证。"
  }
  return `${text}\n取消本次登录：#Tong取消登录`
}

// 第三方 Ticket 服务：GET ?key=<QQ号>，status "0" 表示空闲，成功后返回 ticket/randstr。
export function captchaTicketUrl(challenge, uin, apiUrl = "https://captcha-nt-api.928100.xyz/") {
  const url = trustedUrl(challenge?.url)
  if (!url) throw new Error("QQ 验证链接无效，无法自动获取 Ticket")
  const key = /^[1-9][0-9]{3,9}$/.test(String(uin)) ? String(uin) : url.searchParams.get("uin")
  if (!/^[1-9][0-9]{3,9}$/.test(String(key)))
    throw new Error("缺少有效的 QQ 号，无法自动获取 Ticket")
  const base = new URL(apiUrl)
  base.searchParams.set("key", String(key))
  return base.href
}

export function captchaPageUrl(challenge, pageBase = "https://capnt.928100.xyz/") {
  const url = trustedUrl(challenge?.url)
  if (!url) throw new Error("QQ 验证链接无效，无法打开验证页")
  // 交给 URL 规范化主机名，避免手填大写地址生成大小写混合的链接。
  return `${new URL(pageBase).href}?${url.searchParams}`
}

export function captchaTicket(body) {
  if (typeof body === "string") {
    try {
      body = JSON.parse(body)
    } catch {
      return null
    }
  }
  const ticket = typeof body?.ticket === "string" ? body.ticket.trim() : ""
  const randstr = typeof body?.randstr === "string" ? body.randstr.trim() : ""
  if (!ticket || ticket.length > 8192 || ticket.startsWith("terror_")) return null
  if (!randstr || randstr.length > 256) return null
  if (body.status !== undefined && String(body.status) !== "" && String(body.status) !== "0")
    return null
  return { ticket, randstr }
}

export function captchaAutoMessage(challenge, uin, pageBase) {
  // 自动模式只回链接，减少无关文字。
  return captchaPageUrl(challenge, pageBase)
}

export async function formatWebChallenge(
  challenge,
  { uin = "", auto = false, pageBase, fallbackError = "" } = {},
) {
  if (!challenge || typeof challenge !== "object") return null
  const base = {
    id: String(challenge.id || ""),
    kind: String(challenge.kind || "unsupported"),
    expiresAt: Number(challenge.expiresAt) || 0,
  }
  switch (challenge.kind) {
    case "captcha": {
      const url = trustedUrl(challenge.url)
      if (!url) throw new Error("QQ 验证链接无效，请重新登录")
      let automatic = Boolean(auto)
      let displayUrl = url.href
      if (automatic) {
        try {
          displayUrl = captchaPageUrl(challenge, pageBase)
        } catch {
          automatic = false
        }
      }
      return {
        ...base,
        auto: automatic,
        url: displayUrl,
        manualUrl: url.href,
        fallbackError: String(fallbackError || ""),
      }
    }
    case "device_choice":
      return base
    case "sms_request":
      return {
        ...base,
        phoneNum: String(challenge.phoneNum || ""),
        uplink: Boolean(challenge.uplink),
        receive: Boolean(challenge.receive),
      }
    case "verify_uin":
      return base
    case "sms":
      return {
        ...base,
        phoneNum: String(challenge.phoneNum || ""),
        invalid: Boolean(challenge.invalid),
        resendAt: Number(challenge.resendAt) || 0,
      }
    case "uplink_sms":
      if (!validUplinkSms(challenge)) {
        return {
          ...base,
          phoneNum: String(challenge.phoneNum || ""),
          invalidPayload: true,
        }
      }
      return {
        ...base,
        phoneNum: String(challenge.phoneNum || ""),
        sendTo: challenge.sendTo,
        sms: challenge.sms,
        retryAt: Number(challenge.retryAt) || 0,
        invalidPayload: false,
      }
    case "sms_issue":
      return {
        ...base,
        remoteCode: challenge.remoteCode ?? "",
        canRetry: challenge.retryAt !== undefined,
        retryAt: Number(challenge.retryAt) || 0,
      }
    case "phone":
    case "device": {
      const url = verifiedQrUrl(challenge)
      return {
        ...base,
        qrDataUrl: await QRCode.toDataURL(url.href, { width: 320, margin: 4 }),
        device: Boolean(challenge.device),
        uin: uin ? String(uin) : "",
      }
    }
    default:
      return {
        ...base,
        kind: "unsupported",
        rawKind: String(challenge.kind || ""),
      }
  }
}
