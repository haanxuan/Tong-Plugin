import { createHash } from "node:crypto"

export function connectionSettings(config, server = {}) {
  const settings = config.oneBot
  let address = settings.url
  if (!address) {
    const base = new URL(server.url || `http://127.0.0.1:${server.port || 2536}`)
    if (!["http:", "https:"].includes(base.protocol))
      throw new Error("Yunzai server.url 必须是 HTTP(S) 地址")
    base.protocol = base.protocol === "https:" ? "wss:" : "ws:"
    base.pathname = `${base.pathname.replace(/\/+$/, "")}/OneBotv11`
    address = base.href
  }
  const url = new URL(address)
  if (
    !["ws:", "wss:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new Error("OneBot 反向 WS 地址无效")
  let accessToken = settings.accessToken
  const auth = Object.entries(server.auth || {}).filter(([, value]) => value)
  // 仅当目标由本机配置推导时，自动继承本机的 Authorization Bearer。
  if (!settings.url && auth.length) {
    if (
      auth.length !== 1 ||
      auth[0][0].toLowerCase() !== "authorization" ||
      !/^Bearer \S+$/i.test(String(auth[0][1]))
    )
      throw new Error("Yunzai 使用了额外鉴权头，请为 OneBot 设置可访问的专用地址和鉴权方式")
    const expected = String(auth[0][1]).slice(7)
    if (accessToken && accessToken !== expected)
      throw new Error("OneBot Access Token 与 Yunzai 服务鉴权不一致")
    accessToken ||= expected
  }
  return {
    name: settings.name,
    kind: "reverse_ws",
    enabled: true,
    url: url.href,
    accessToken,
    heartbeatSeconds: settings.heartbeatSeconds,
    reconnectSeconds: settings.reconnectSeconds,
    requestTimeoutSeconds: settings.requestTimeoutSeconds,
    reportSelfMessage: !config.ignoreSelf,
  }
}

export function connectionFingerprint(body) {
  return createHash("sha256").update(JSON.stringify(body)).digest("hex")
}

export function sameConnection(row, body, cached) {
  const fields = [
    "name",
    "instanceId",
    "kind",
    "enabled",
    "url",
    "heartbeatSeconds",
    "reconnectSeconds",
    "requestTimeoutSeconds",
    "reportSelfMessage",
  ]
  if (fields.some(key => row[key] !== body[key])) return false
  if (!body.accessToken) return !row.hasAccessToken
  return (
    row.hasAccessToken &&
    cached?.revision === row.revision &&
    cached?.fingerprint === connectionFingerprint(body)
  )
}

// 每份响应只建一次索引；不持有跨请求缓存，保持实时状态及缺失账号语义。
export function connectionStatusIndex(connection) {
  const accounts = connection?.status?.accounts
  const index = new Map()
  if (Array.isArray(accounts))
    for (const account of accounts)
      if (!index.has(account.instanceId)) index.set(account.instanceId, account)
  return instanceId =>
    instanceId && Array.isArray(accounts) ? index.get(instanceId) : connection?.status
}

export function connectionStatus(connection, instanceId) {
  const accounts = connection?.status?.accounts
  if (instanceId && Array.isArray(accounts))
    return accounts.find(account => account.instanceId === instanceId)
  return connection?.status
}

export function nodeConnected(connection, instanceId) {
  const status = connectionStatus(connection, instanceId)
  return status?.connected === true || status?.state === "connected"
}
