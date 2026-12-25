import { randomUUID } from "node:crypto"
import { watchFile, unwatchFile } from "node:fs"
import fs from "node:fs/promises"
import { isIP } from "node:net"
import path from "node:path"
import { isDeepStrictEqual } from "node:util"
import YAML from "yaml"

export const profiles = {
  Linux: "linux-x64-3.2.35-54395",
  Mac: "macos-x64-7.0.3-54395",
}

export const defaults = {
  enabled: true,
  // 默认沿用外部服务；开启后才在 data/TongBot 自动安装和启动。
  localService: false,
  // 下载和版本查询分别配置，留空直连 GitHub。
  githubProxy: "",
  githubApiProxy: "",
  autoUpdate: {
    mode: "notify",
    intervalMinutes: 360,
    notifyIntervalSeconds: 5,
    targets: [],
  },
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
  // 自动 Ticket 查询独立于 QQ 登录状态轮询，默认每 2.5 秒查询一次。
  captchaPollIntervalMs: 2500,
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
  webLogin: {
    // 独立监听地址与端口，用于提供网页扫码/密码登录页面及 API。
    enabled: false,
    host: "127.0.0.1",
    port: 8087,
    accessToken: "",
    allowedOrigins: [],
    sessionTtlSeconds: 900,
    maxSessions: 20,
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
export function validateWebLoginConfig(input = {}) {
  if (input !== undefined && (!input || typeof input !== "object" || Array.isArray(input)))
    throw new Error("Tong webLogin 必须是对象")
  const web = { ...defaults.webLogin, ...input }
  if (typeof web.enabled !== "boolean") throw new Error("Tong webLogin.enabled 必须为布尔值")
  if (typeof web.host !== "string") throw new Error("Tong webLogin.host 必须为字符串")
  let host = web.host.trim()
  if (/^\[[^\]]+\]$/.test(host)) host = host.slice(1, -1)
  if (
    !host ||
    /[\s/?#@\x00-\x1f\x7f[\]]/.test(host) ||
    (host.includes(":") && !isIP(host))
  )
    throw new Error("Tong webLogin.host 必须是有效的主机名或 IP 地址，不能包含端口或路径")
  web.host = host
  for (const [field, min, max] of [
    ["port", 1, 65535],
    ["sessionTtlSeconds", 60, 86400],
    ["maxSessions", 1, 200],
  ])
    if (!Number.isInteger(web[field]) || web[field] < min || web[field] > max)
      throw new Error(`Tong webLogin.${field} 必须是 ${min}～${max} 的整数`)
  if (typeof web.accessToken !== "string") throw new Error("Tong webLogin.accessToken 必须为字符串")
  if (web.accessToken && (!/^[\x21-\x7e]+$/.test(web.accessToken) || web.accessToken.length > 256))
    throw new Error("Tong webLogin.accessToken 只能包含无空格的可见 ASCII 字符，最长 256 字符")
  if (!Array.isArray(web.allowedOrigins))
    throw new Error("Tong webLogin.allowedOrigins 必须是来源地址列表")
  web.allowedOrigins = [
    ...new Set(
      web.allowedOrigins.map(item => {
        if (typeof item !== "string" || !item.trim())
          throw new Error("Tong webLogin.allowedOrigins 只能包含非空来源地址")
        const value = item.trim()
        if (value === "*") return "*"
        let parsed
        try {
          parsed = new URL(value)
        } catch {
          throw new Error("Tong webLogin.allowedOrigins 必须填写完整的 HTTP(S) 来源地址")
        }
        if (
          !["http:", "https:"].includes(parsed.protocol) ||
          parsed.username ||
          parsed.password ||
          parsed.pathname !== "/" ||
          parsed.search ||
          parsed.hash
        )
          throw new Error("Tong webLogin.allowedOrigins 只接受协议、域名和端口，不能包含路径或参数")
        return parsed.origin
      }),
    ),
  ]
  return web
}

function validateAutoUpdate(input = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw new Error("Tong autoUpdate 必须是对象")
  const update = { ...defaults.autoUpdate, ...input }
  if (!["off", "notify", "update", "restart"].includes(update.mode))
    throw new Error("Tong autoUpdate.mode 必须是 off、notify、update 或 restart")
  if (!Number.isInteger(update.intervalMinutes) || update.intervalMinutes < 1 || update.intervalMinutes > 10080)
    throw new Error("Tong autoUpdate.intervalMinutes 必须是 1～10080 的整数")
  if (!Number.isInteger(update.notifyIntervalSeconds) || update.notifyIntervalSeconds < 1 || update.notifyIntervalSeconds > 300)
    throw new Error("Tong autoUpdate.notifyIntervalSeconds 必须是 1～300 的整数")
  if (!Array.isArray(update.targets)) throw new Error("Tong autoUpdate.targets 必须是通知目标列表")
  update.targets = [...new Set(update.targets.map(item => {
    if (typeof item !== "string" || !/^(private|group):[1-9]\d{0,19}$/.test(item.trim()))
      throw new Error("更新通知目标请填写 private:QQ号 或 group:群号")
    return item.trim()
  }))]
  return update
}

function validateGithubProxy(value, field) {
  if (value == null) return ""
  if (typeof value !== "string") throw new Error(`Tong ${field} 必须为字符串`)
  const text = value.trim()
  if (!text) return ""
  const proxy = text.replace(/\/+$/, "")
  const base = proxy.replace(/\/\{(?:url|path)\}$/, "")
  if (!/^https?:\/\/[^/]/i.test(base) || /[\s\\?#{}]/.test(base) || !URL.canParse(base))
    throw new Error(`Tong ${field} 请填 HTTP(S) 地址，可在末尾加 /{url} 或 /{path}`)
  const url = new URL(base)
  if (url.username || url.password || url.port === "0")
    throw new Error(`Tong ${field} 不能包含账号、密码或无效端口`)
  return proxy
}

export function validateConfig(input = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw new Error("Tong 配置必须是对象")
  const config = { ...defaults, ...input }
  config.autoUpdate = validateAutoUpdate(input.autoUpdate)
  for (const field of ["githubProxy", "githubApiProxy"])
    config[field] = validateGithubProxy(config[field], field)
  if (
    input.oneBot !== undefined &&
    (!input.oneBot || typeof input.oneBot !== "object" || Array.isArray(input.oneBot))
  )
    throw new Error("Tong oneBot 必须是对象")
  config.oneBot = { ...defaults.oneBot, ...input.oneBot }
  config.webLogin = validateWebLoginConfig(input.webLogin)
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
  if (config.localService) {
    if (url.protocol !== "http:" || !["127.0.0.1", "localhost"].includes(url.hostname) ||
      url.pathname !== "/" || url.port === "0")
      throw new Error("本机托管需要将 baseUrl 设为 http://127.0.0.1:端口，例如 http://127.0.0.1:8080")
    url.hostname = "127.0.0.1"
  }
  config.baseUrl = url.href.replace(/\/+$/, "")
  resolveProtocol(config.defaultProtocol)
  for (const field of ["username", "password"])
    if (typeof config[field] !== "string") throw new Error(`Tong ${field} 必须为字符串`)
  for (const field of ["enabled", "localService", "ignoreSelf", "captchaAuto"])
    if (typeof config[field] !== "boolean") throw new Error(`Tong ${field} 必须为布尔值`)
  for (const field of [
    "requestTimeoutMs",
    "reconnectIntervalMs",
    "syncIntervalMs",
    "pollIntervalMs",
    "captchaPollIntervalMs",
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

// 串行处理同一文件的补齐写回和主动保存，避免两者互相覆盖。
const fileQueues = new Map()
function withConfigFile(file, action) {
  const task = (fileQueues.get(file) ?? Promise.resolve()).catch(() => {}).then(action)
  fileQueues.set(file, task)
  const release = () => {
    if (fileQueues.get(file) === task) fileQueues.delete(file)
  }
  void task.then(release, release)
  return task
}

async function writeConfigFile(file, source, expectedSource) {
  await fs.mkdir(path.dirname(file), { recursive: true })
  const temporary = `${file}.${randomUUID()}.tmp`
  try {
    await fs.writeFile(temporary, source, { mode: 0o600, flag: "wx" })
    if (expectedSource !== undefined) {
      const current = await fs.readFile(file, "utf8").catch(err => {
        if (err.code === "ENOENT") return null
        throw err
      })
      // 补齐过程中编辑器再次保存时，重新读取最新文件再补齐。
      if (current !== expectedSource) return false
    }
    await fs.rename(temporary, file)
    return true
  } finally {
    await fs.rm(temporary, { force: true })
  }
}

function fillMissing(document, mapping, input, template) {
  let changed = false
  for (const [key, value] of Object.entries(template)) {
    if (!Object.hasOwn(input, key)) {
      mapping.set(key, document.createNode(structuredClone(value)))
      changed = true
    } else if (value && typeof value === "object" && !Array.isArray(value)) {
      let child = mapping.get(key, true)
      if (YAML.isAlias(child)) child = child.resolve(document)
      if (YAML.isMap(child))
        changed = fillMissing(document, child, input[key], value) || changed
    }
  }
  return changed
}

async function readConfig(file, fallback) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const source = await fs.readFile(file, "utf8").catch(err => {
      if (err.code === "ENOENT" && fallback) return null
      throw err
    })
    if (source === null) {
      const config = validateConfig(fallback)
      const restored = await withConfigFile(file, () =>
        writeConfigFile(file, `# Tong.Bot 管理 API；保存后自动生效\n${YAML.stringify(config)}`, null),
      )
      if (restored) return config
      continue
    }
    let document, input
    try {
      document = YAML.parseDocument(source)
      if (document.errors.length) throw new Error()
      input = document.toJS()
    } catch {
      // 不把解析器附带的配置原文写入日志，避免泄露管理密码。
      throw new Error("Tong 配置 YAML 格式错误")
    }
    if (input === null || input === undefined) throw new Error("Tong 配置文件为空")
    // 先校验已有值，格式错误时绝不通过默认值掩盖问题或覆盖原文件。
    const config = validateConfig(input)
    if (!fillMissing(document, document.contents, input, defaults)) return config
    const completed = await withConfigFile(file, () =>
      writeConfigFile(file, document.toString(), source),
    )
    if (completed) return config
  }
  throw new Error("Tong 配置持续变化，稍后重试补齐")
}

export async function loadConfig() {
  return readConfig(configPath, defaults)
}

export function watchConfig(
  onChange,
  onError,
  { file = configPath, interval = 1000, debounceMs = 300, initialConfig } = {},
) {
  let closed = false,
    timer,
    running = false,
    dirty = false
  let lastConfig = initialConfig, lastApplied
  const drain = async () => {
    if (running || closed) return
    running = true
    try {
      while (dirty && !closed) {
        dirty = false
        try {
          const config = await readConfig(file, lastConfig)
          if (!closed && !isDeepStrictEqual(config, lastApplied)) {
            await onChange(config)
            lastConfig = config
            lastApplied = config
          }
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

// 安装可能耗时较长，只写开关，不覆盖下载期间用户保存的配置和注释。
export function enableLocalService(expected) {
  return withConfigFile(configPath, async () => {
    const source = await fs.readFile(configPath, "utf8")
    const document = YAML.parseDocument(source)
    const changed = new Error("安装期间配置发生变化，请确认配置后重新发送 #Tong安装")
    if (document.errors.length || !isDeepStrictEqual(validateConfig(document.toJS()), expected))
      throw changed
    document.set("localService", true)
    const config = validateConfig(document.toJS())
    if (!(await writeConfigFile(configPath, document.toString(), source))) throw changed
    return config
  })
}

export async function saveConfig(input) {
  const config = validateConfig(input)
  return withConfigFile(configPath, async () => {
    await writeConfigFile(
      configPath,
      `# Tong.Bot 管理 API；保存后自动生效\n${YAML.stringify(config)}`,
    )
    return config
  })
}
