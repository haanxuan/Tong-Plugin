import { randomUUID } from "node:crypto"
import { watchFile, unwatchFile } from "node:fs"
import fs from "node:fs/promises"
import path from "node:path"
import YAML from "yaml"

export const profiles = {
  Linux: "linux-x64-3.2.35-54395",
  Mac: "macos-x64-7.0.3-54395",
}

export const defaults = {
  enabled: true,
  baseUrl: "http://127.0.0.1:8080",
  username: "",
  password: "",
  defaultProtocol: "Linux",
  permission: "master",
  requestTimeoutMs: 45000,
  reconnectIntervalMs: 5000,
  syncIntervalMs: 30000,
  loginTimeoutSeconds: 180,
  pollIntervalMs: 2000,
  ignoreSelf: true,
  // 默认自动通过第三方服务获取滑块 Ticket，失败时回退手动提交。
  captchaAuto: true,
  captchaTimeoutSeconds: 90,
  captchaRetry: 2,
  // 自动 Ticket 接口与验证页；可换第三方服务，需为 https 根地址。
  captchaApiUrl: "https://captcha-nt-api.928100.xyz/",
  captchaPageBase: "https://CapNT.928100.xyz/",
  // 留空可管理全部账号；填写实例 ID 仅限制插件指令操作范围，不限制全局 WS。
  instanceIds: [],
  oneBot: {
    // Tong.Bot 全部 QQ 账号共用这一条全局反向 WS 配置。
    url: "",
    accessToken: "",
    name: "Yunzai-Tong",
    heartbeatSeconds: 15,
    reconnectSeconds: 5,
    requestTimeoutSeconds: 45,
    connectTimeoutSeconds: 45,
  },
}

export const configPath = path.resolve("config/Tong.yaml")

export function resolveProtocol(value) {
  const input = String(value).trim()
  for (const [name, profile] of Object.entries(profiles))
    if (
      input.toLowerCase() === name.toLowerCase() ||
      input === profile ||
      (name === "Mac" && input.toLowerCase() === "macos")
    )
      return profile
  throw new Error("协议无效，请使用 Linux、Mac 或对应的完整 profile")
}

export function validateConfig(input = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw new Error("Tong 配置必须是对象")
  const config = { ...defaults, ...input }
  if (
    input.oneBot !== undefined &&
    (!input.oneBot || typeof input.oneBot !== "object" || Array.isArray(input.oneBot))
  )
    throw new Error("Tong oneBot 必须是对象")
  config.oneBot = { ...defaults.oneBot, ...input.oneBot }
  config.baseUrl = String(config.baseUrl).trim()
  if (!/^https?:\/\//i.test(config.baseUrl)) config.baseUrl = `http://${config.baseUrl}`
  const url = new URL(config.baseUrl)
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new Error("Tong 服务地址必须是 HTTP(S) 地址，不能包含账号、查询参数或片段")
  config.baseUrl = url.href.replace(/\/+$/, "")
  resolveProtocol(config.defaultProtocol)
  for (const field of ["username", "password"])
    if (typeof config[field] !== "string") throw new Error(`Tong ${field} 必须为字符串`)
  for (const field of ["enabled", "ignoreSelf", "captchaAuto"])
    if (typeof config[field] !== "boolean") throw new Error(`Tong ${field} 必须为布尔值`)
  for (const field of [
    "requestTimeoutMs",
    "reconnectIntervalMs",
    "syncIntervalMs",
    "pollIntervalMs",
  ])
    if (!Number.isInteger(config[field]) || config[field] < 100 || config[field] > 3600000)
      throw new Error(`Tong ${field} 必须是 100～3600000 的整数`)
  if (
    !Number.isInteger(config.loginTimeoutSeconds) ||
    config.loginTimeoutSeconds < 1 ||
    config.loginTimeoutSeconds > 3600
  )
    throw new Error("Tong loginTimeoutSeconds 必须是 1～3600 的整数")
  if (
    !Number.isInteger(config.captchaTimeoutSeconds) ||
    config.captchaTimeoutSeconds < 10 ||
    config.captchaTimeoutSeconds > 300
  )
    throw new Error("Tong captchaTimeoutSeconds 必须是 10～300 的整数")
  if (!Number.isInteger(config.captchaRetry) || config.captchaRetry < 0 || config.captchaRetry > 10)
    throw new Error("Tong captchaRetry 必须是 0～10 的整数")
  // Ticket 接口允许 http 与自定义端口（便于本地或自建服务）；验证页面向用户仍要求 https 标准端口。
  for (const [field, label, protocols, allowPort] of [
    ["captchaApiUrl", "Ticket 接口地址", ["http:", "https:"], true],
    ["captchaPageBase", "验证页地址", ["https:"], false],
  ]) {
    if (typeof config[field] !== "string" || !config[field].trim())
      throw new Error(`Tong ${label}不能为空`)
    const value = config[field].trim()
    let parsed
    try {
      parsed = new URL(value)
    } catch {
      throw new Error(`Tong ${label}必须是完整 URL`)
    }
    if (!protocols.includes(parsed.protocol) || parsed.username || parsed.password)
      throw new Error(
        `Tong ${label}必须是 ${protocols.map(protocol => protocol.replace(":", "")).join("/")} 地址且不能包含账号`,
      )
    if (parsed.search || parsed.hash) throw new Error(`Tong ${label}不能包含查询参数或片段`)
    if (!allowPort && parsed.port) throw new Error(`Tong ${label}不能包含端口`)
    config[field] =
      parsed.origin + (parsed.pathname === "/" ? "/" : `${parsed.pathname.replace(/\/+$/, "")}/`)
  }
  if (!["master", "owner", "admin", "all"].includes(config.permission))
    throw new Error("Tong permission 无效")
  if (
    !Array.isArray(config.instanceIds) ||
    config.instanceIds.some(id => typeof id !== "string" || !id.trim())
  )
    throw new Error("Tong instanceIds 必须是实例 ID 字符串列表")
  config.instanceIds = [...new Set(config.instanceIds.map(id => id.trim()))]
  for (const field of ["url", "accessToken", "name"])
    if (typeof config.oneBot[field] !== "string")
      throw new Error(`Tong oneBot.${field} 必须为字符串`)
  if (config.oneBot.url) {
    const ws = new URL(config.oneBot.url)
    if (
      !["ws:", "wss:"].includes(ws.protocol) ||
      ws.username ||
      ws.password ||
      ws.search ||
      ws.hash
    )
      throw new Error("OneBot 地址必须是 ws/wss 地址，不能带账号、查询参数或片段")
  }
  if (!/^[\x21-\x7e]*$/.test(config.oneBot.accessToken))
    throw new Error("OneBot Access Token 只能包含无空格的可见 ASCII 字符")
  if (
    !config.oneBot.name.trim() ||
    Buffer.byteLength(config.oneBot.name) > 64 ||
    /[\x00-\x1f\x7f]/.test(config.oneBot.name)
  )
    throw new Error("OneBot 连接名必须为 1～64 字节且不能包含控制字符")
  config.oneBot.name = config.oneBot.name.trim()
  for (const [field, min, max] of [
    ["heartbeatSeconds", 5, 3600],
    ["reconnectSeconds", 1, 300],
    ["requestTimeoutSeconds", 1, 120],
    ["connectTimeoutSeconds", 1, 3600],
  ])
    if (
      !Number.isInteger(config.oneBot[field]) ||
      config.oneBot[field] < min ||
      config.oneBot[field] > max
    )
      throw new Error(`Tong oneBot.${field} 必须是 ${min}～${max} 的整数`)
  return config
}

async function readConfig(file) {
  const source = await fs.readFile(file, "utf8")
  let input
  try {
    input = YAML.parse(source)
  } catch {
    // 不把解析器附带的配置原文写入日志，避免泄露管理密码。
    throw new Error("Tong 配置 YAML 格式错误")
  }
  if (input === null || input === undefined) throw new Error("Tong 配置文件为空")
  return validateConfig(input)
}

export async function loadConfig() {
  try {
    return await readConfig(configPath)
  } catch (err) {
    if (err.code !== "ENOENT") throw err
    return saveConfig(defaults)
  }
}

export function watchConfig(
  onChange,
  onError,
  { file = configPath, interval = 1000, debounceMs = 300 } = {},
) {
  let closed = false,
    timer,
    running = false,
    dirty = false
  const drain = async () => {
    if (running || closed) return
    running = true
    try {
      while (dirty && !closed) {
        dirty = false
        try {
          const config = await readConfig(file)
          if (!closed) await onChange(config)
        } catch (err) {
          if (!closed) onError(err)
        }
      }
    } finally {
      running = false
    }
  }
  const changed = () => {
    clearTimeout(timer)
    timer = setTimeout(() => {
      dirty = true
      void drain()
    }, debounceMs)
    timer.unref()
  }
  // 轮询可兼容编辑器通过临时文件替换 YAML 的保存方式。
  watchFile(file, { interval, persistent: false }, changed)
  changed()
  return () => {
    closed = true
    clearTimeout(timer)
    unwatchFile(file, changed)
  }
}

export async function saveConfig(input) {
  const config = validateConfig(input)
  await fs.mkdir(path.dirname(configPath), { recursive: true })
  const temporary = `${configPath}.${randomUUID()}.tmp`
  try {
    await fs.writeFile(
      temporary,
      `# Tong.Bot 管理 API；保存后自动生效\n${YAML.stringify(config)}`,
      { mode: 0o600, flag: "wx" },
    )
    await fs.rename(temporary, configPath)
  } finally {
    await fs.rm(temporary, { force: true })
  }
  return config
}
