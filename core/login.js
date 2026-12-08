// 群消息的 message_id 可能由各接收账号分别生成，不能用于跨 Bot 去重。
export function loginRequest(event) {
  const requesterId = [event.user_id, event.sender?.user_id].find(value =>
    /^[1-9][0-9]{4,11}$/.test(String(value)),
  )
  const userId = String(requesterId ?? event.user_id ?? event.sender?.user_id ?? "unknown")
  const group = event.group_id !== undefined && event.group_id !== null
  if (!group)
    return { key: JSON.stringify(["private", String(event.self_id), userId]), requesterId }

  const selfId = String(event.self_id)
  const mentions = (Array.isArray(event.message) ? event.message : [])
    .filter(item => item.type === "at")
    .map(item => String(item.qq ?? item.data?.qq ?? ""))
    .filter(qq => qq && qq !== "all")
  if (mentions.length && !mentions.includes(selfId)) return null
  if (
    !mentions.length &&
    !event.atBot &&
    event.at &&
    event.at !== "all" &&
    String(event.at) !== selfId
  )
    return null

  const key = JSON.stringify(["group", String(event.group_id), userId])
  const time = Number(event.time)
  const hasTime = Number.isFinite(time) && time > 0
  const timestamp = hasTime ? Math.floor(time >= 1e12 ? time / 1000 : time) : null
  const text = String(event.msg).trim().replace(/\s+/g, " ")
  return {
    key,
    requesterId,
    messageKey: JSON.stringify([key, timestamp, text]),
    // 缺少原始消息时间时仅短暂去重，避免影响用户再次发送命令。
    messageTtl: hasTime ? 5 * 60 * 1000 : 2000,
  }
}
