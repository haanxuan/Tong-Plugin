// Yunzai 每个 QQ 只保留一个 Bot 槽位（Bot[uin]）。
// 其他适配器登录同一 QQ 时会覆盖该槽位，掉线后还可能残留，导致 OneBotv11 消息被错误路由。
// 这里只做判断与清理，不依赖核心内部字段之外的东西。
export const ONEBOT_ADAPTER = "OneBotv11"

export function adapterName(bot) {
  return bot?.adapter?.name || ""
}

export function isOneBotBot(bot) {
  return adapterName(bot) === ONEBOT_ADAPTER
}

// true 明确在线，false 明确离线，null 无法判断（按在线处理，避免抢占真实账号）。
export function otherBotAlive(bot, uin) {
  if (!bot || typeof bot !== "object") return null
  for (const probe of [bot.adapter, bot, bot.sdk, bot.core]) {
    if (probe && typeof probe.isConnecting === "function") {
      try {
        if (probe.isConnecting(uin) === true) return true
      } catch {}
    }
  }
  for (const probe of [bot, bot.sdk, bot.core]) {
    if (probe && typeof probe.isOnline === "function") {
      try {
        const value = probe.isOnline()
        if (typeof value === "boolean") return value
      } catch {}
    }
  }
  if (bot.ws && typeof bot.ws === "object") {
    if (bot.ws.readyState === 1) return true
    if (bot.ws.readyState === 3) return false
  }
  return null
}

// 清掉某个 QQ 的槽位、Bot.uin 索引和失效的默认账号缓存。
export function clearBotSlot(host, uin) {
  if (!host) return false
  const existed = host[uin] !== undefined
  delete host[uin]
  const list = host.uin
  if (Array.isArray(list)) {
    for (let i = list.length - 1; i >= 0; i--)
      if (String(list[i]) === String(uin)) list.splice(i, 1)
    if (list.now !== undefined && !list.some(id => String(id) === String(list.now))) delete list.now
  }
  return existed
}
