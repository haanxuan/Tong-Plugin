export const statusMessages = Object.freeze({
  QR_EXPIRED: "二维码已过期",
  QR_UNAVAILABLE: "当前没有可用的登录二维码",
  QR_CANCELLED: "扫码登录已取消",
  QR_TLV_UNSUPPORTED: "QQ 返回了当前暂不支持的扫码验证信息",
  QR_FETCH_STARTED: "正在获取登录二维码",
  QR_READY: "登录二维码已准备好",
  QR_SCANNED: "已扫码，请勾选 下次登录无需手机确认",
  LOGIN_QR_REQUIRED: "账号需要重新扫码登录",
  LOGIN_PROFILE_UNSUPPORTED: "当前登录协议暂不支持",
  LOGIN_ACCOUNT_MISMATCH: "登录 QQ 与目标账号不一致",
  LOGIN_SSO_REJECTED: "QQ 登录验证未通过，请重新登录",
  LOGIN_TICKET_MISSING: "登录凭据缺失，请重新扫码登录",
  ACCOUNT_ALREADY_RUNNING: "此账号已有登录任务正在运行",
  ACCOUNT_ALREADY_ONLINE: "此 QQ 已在线，请先停止原实例",
  ACCOUNT_LOGIN_IN_PROGRESS: "此 QQ 已有登录任务正在进行",
  ACCOUNT_UIN_INVALID: "请输入有效的 QQ 号",
  LOGIN_PASSWORD_REQUIRED: "请输入 1～256 个 UTF-8 字节的 QQ 密码",
  LOGIN_PASSWORD_INVALID: "QQ 号或密码错误，请核对后重试",
  LOGIN_PASSWORD_REFUSED: "QQ 暂不允许此账号使用密码登录，请尝试扫码登录",
  LOGIN_PASSWORD_REJECTED: "QQ 拒绝了密码登录，请在手机 QQ 检查账号状态或使用扫码登录",
  LOGIN_SYSTEM_FAILED: "QQ 登录返回系统错误，请稍后重试或改用扫码登录",
  LOGIN_NEW_DEVICE_SYSTEM_FAILED: "设备验证后 QQ 返回系统错误，请稍后重试或改用扫码登录",
  LOGIN_ACCOUNT_PROTECTED: "请先在手机 QQ 完成账号安全检查",
  LOGIN_RATE_LIMITED: "验证次数过多，请稍后再试",
  LOGIN_CHALLENGE_EXPIRED: "本次验证已失效，请查看最新验证或重新登录",
  LOGIN_CHALLENGE_MISMATCH: "验证步骤已变化，请发送 #Tong验证 查看最新步骤",
  LOGIN_CHALLENGE_LIMIT: "本次登录验证步骤过多，请重新登录",
  LOGIN_CHALLENGE_INVALID: "QQ 返回的验证信息不完整，请重新登录",
  LOGIN_CHALLENGE_UNSUPPORTED: "暂不支持 QQ 要求的验证方式，请尝试扫码登录",
  LOGIN_VERIFY_UIN_MISMATCH: "输入的 QQ 号与本次登录账号不一致，请核对后重试",
  LOGIN_VERIFICATION_ACCOUNT_MISMATCH: "安全验证页面的账号与本次登录的 QQ 不一致",
  LOGIN_CAPTCHA_INVALID: "请填写完整的人机验证结果 ticket 和 randstr",
  LOGIN_CAPTCHA_REJECTED: "人机验证未通过，请重新登录",
  LOGIN_SMS_UNAVAILABLE: "当前无法使用短信验证，请改用手机 QQ 验证",
  LOGIN_SMS_FORMAT: "短信验证码应为 6 位数字",
  LOGIN_SMS_INVALID: "短信验证码错误，请核对后重试",
  LOGIN_SMS_EXPIRED: "短信验证码已失效，请重新登录",
  LOGIN_SMS_REFUSED: "QQ 暂未允许发送短信，请使用手机 QQ 验证或扫码登录",
  LOGIN_SMS_COOLDOWN: "短信发送冷却中，请稍后重试",
  LOGIN_SMS_RESPONSE_INVALID: "QQ 返回的短信验证信息无效，请重新登录或改用手机 QQ 验证",
  LOGIN_UPLINK_SMS_PENDING: "QQ 尚未收到短信，请稍后再次检查",
  LOGIN_UPLINK_SMS_COOLDOWN: "短信检查冷却中，请稍后重试",
  LOGIN_UPLINK_SMS_REJECTED: "QQ 未通过短信验证，请核对手机号、收件号码和短信内容",
  LOGIN_COOKIE_INVALID: "QQ 未接受本次验证凭据，请改用扫码登录",
  LOGIN_CHALLENGE_COOKIE_EXPIRED: "本次身份验证凭据已失效，请重新登录",
  LOGIN_COOKIE_EXPIRED: "登录凭据已过期，请重新登录",
  LOGIN_COOKIE_LIMIT: "本次验证凭据已达到使用次数上限，请稍后重新登录",
  LOGIN_DEVICE_FAILED: "无法取得新设备验证结果，请重新登录",
  LOGIN_SSO_ENCRYPTION_INVALID: "QQ 登录响应加密方式异常，已停止登录",
  LOGIN_SSO_ACCOUNT_MISSING: "QQ 登录响应缺少账号信息，无法确认身份",
  LOGIN_SSO_ACCOUNT_MISMATCH: "QQ 登录响应账号与本次登录的 QQ 不一致",
  LOGIN_HEADER_ACCOUNT_MISSING: "QQ 登录响应头中的账号信息不完整",
  LOGIN_HEADER_ACCOUNT_MISMATCH: "QQ 登录响应头中的账号与本次登录的 QQ 不一致",
  LOGIN_RESULT_ACCOUNT_MISSING: "QQ 登录结果缺少有效账号",
  LOGIN_RESULT_ACCOUNT_MISMATCH: "QQ 登录结果中的账号与本次登录的 QQ 不一致",
  ACCOUNT_OFFLINE: "账号当前未在线，请先登录账号",
  ACCOUNT_STOPPED: "账号已停止",
  ACCOUNT_KICKED: "QQ 账号连接已断开或被踢下线",
  ACCOUNT_ALREADY_EXISTS: "该 QQ 账号已存在",
  ACCOUNT_NOT_FOUND: "找不到该账号实例",
  ACCOUNT_SELECTION_REQUIRED: "找到多个匹配账号，请使用实例 ID 指定账号",
  ACCOUNT_IDENTITY_UNBOUND: "账号尚未绑定 QQ，请先扫码登录",
  ACCOUNT_TRANSFER_SUSPENDED: "账号已迁移并暂停，请先在管理台恢复",
  ACCOUNT_DEVICE_MISSING: "账号设备资料缺失，请检查 Tong.Bot 账号数据",
  ACCOUNT_SESSION_MISSING: "账号登录凭据缺失，请重新扫码登录",
  ACCOUNT_SHUTDOWN_TIMEOUT: "停止账号超时，请检查 Tong.Bot 运行状态",
  ACCOUNT_TASK_FAILED: "账号运行任务异常，请查看 Tong.Bot 状态或日志",
  CONNECTION_NOT_CONFIGURED: "签名服务尚未配置，请先检查 Tong.Bot 设置",
  SIGNING_POLICY_MISSING: "账号缺少签名策略，请先检查 Tong.Bot 签名配置",
  SIGNING_SERVER_DISCONNECTED: "无法连接签名服务，请检查签名服务是否运行及网络是否可达",
  SIGNING_HTTP_OUTCOME_UNKNOWN: "签名请求结果暂时无法确认，请等待 Tong.Bot 核对后再重试",
  SIGNING_CONTEXT_EXPIRED: "签名会话已过期，请稍候让 Tong.Bot 自动恢复后重试",
  SIGNING_UNAUTHORIZED: "签名服务认证失败，请检查签名服务密钥配置",
  SIGNING_REMOTE_REJECTED: "签名服务拒绝了登录请求",
  SIGNING_RESOURCE_EXHAUSTED: "签名服务资源不足，请稍后重试",
  SIGNING_READY_TIMEOUT: "等待签名服务就绪超时",
  EASY_LOGIN_A1_MISSING: "旧登录凭据不足以恢复账号，请重新扫码登录",
  EASY_LOGIN_FIELD_MISSING: "登录凭据不完整，请重新扫码登录",
  EASY_LOGIN_REJECTED: "QQ 拒绝了旧登录凭据，请重新扫码登录",
  TONG_SIGN_FRESH_QR_REQUIRED: "当前登录状态需要重新扫码",
  MAC_ALIVE_TIMEOUT: "等待 QQ 在线响应超时",
  MAC_SECURITY_TIMEOUT: "等待 QQ 安全验证超时",
  MAC_QR_FETCH_TIMEOUT: "获取二维码超时",
  MAC_QR_POLL_TIMEOUT: "等待扫码确认超时",
  MAC_A1_TIMEOUT: "获取登录凭据超时",
  MAC_KEY_EXCHANGE_TIMEOUT: "登录密钥交换超时",
  MAC_EASY_LOGIN_TIMEOUT: "恢复登录超时",
  MAC_DEVICE_LOGIN_TIMEOUT: "设备确认登录超时",
  MAC_REPORT_TIMEOUT: "等待登录状态确认超时",
  MAC_QR_ST_KEY_UNAVAILABLE: "当前二维码加密方式暂不支持，请更新 Tong.Bot 或重新获取二维码",
  MAC_QR_SPECIAL_LOGIN_UNSUPPORTED:
    "QQ 要求特殊登录验证，当前流程暂不支持；请在 Tong.Bot 管理台按提示处理",
  MAC_OICQ_SESSION_KEY_UNAVAILABLE: "登录会话密钥不可用，请重新扫码登录",
  MAC_OICQ_ENCRYPTION_UNSUPPORTED: "QQ 返回了暂不支持的登录加密方式，请更新 Tong.Bot",
})

const codePattern = /\b[A-Z][A-Z0-9_]{2,}\b/g

export function translateStatus(value) {
  const message = typeof value === "string" ? value : value?.message
  const code = typeof value === "object" && value ? value.code : undefined
  const text = String(message ?? value ?? "未知错误").trim()
  if (code && statusMessages[code]) {
    if (text && text !== code && text.includes(code))
      return text.replaceAll(code, statusMessages[code])
    return statusMessages[code]
  }
  if (statusMessages[text]) return statusMessages[text]
  const codes = text.match(codePattern) ?? []
  let translated = text
  for (const statusCode of codes)
    translated = translated.replaceAll(
      statusCode,
      statusMessages[statusCode] ?? `未知错误码 ${statusCode}`,
    )
  if (translated !== text) return translated
  if (/^[A-Z][A-Z0-9_]{2,}$/.test(text))
    return `Tong.Bot 返回了暂未收录的错误码（${text}），请查看管理台状态或日志`
  return text || "发生未知错误，请查看 Tong.Bot 状态或日志"
}
