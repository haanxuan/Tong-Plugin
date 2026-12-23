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
  const millis = hasTime ? Math.round(time >= 1e12 ? time : time * 1000) : null
  const timestamp = hasTime ? Math.floor(millis / 1000) : null
  const sequence = event.message_seq ?? event.messageSeq
  const text = String(event.msg).trim().replace(/\s+/g, " ")
  return {
    key,
    requesterId,
    messageKey: JSON.stringify([key, timestamp, text]),
    receipt: {
      receiver: selfId,
      id: event.message_id == null ? null : String(event.message_id),
      sequence: sequence == null ? null : String(sequence),
      millis: millis % 1000 ? millis : null,
    },
    // 缺少原始消息时间时仅短暂去重，避免影响用户再次发送命令。
    messageTtl: hasTime ? 5 * 60 * 1000 : 2000,
  }
}

// 同一群、发送者、秒和指令可对应多次发送。优先使用群序号；没有群序号时，
// 每一份原消息最多匹配各接收 Bot 的一个本地消息 ID，不把不同 Bot 的 ID 直接比较。
export function duplicateLogin(messages, key, receipt, ttl) {
  const now = Date.now()
  // 热更新可能带来旧版本的 messageKey -> 过期时间记录。
  for (const [id, entry] of messages) if ((entry.expires ?? entry) <= now) messages.delete(id)
  if (!key) return false
  if (messages.has(key)) return true
  const { receiver, id, sequence, millis } = receipt ?? {}
  let copy
  for (const entry of messages.values()) {
    if (entry.key !== key) continue
    if (sequence != null && entry.sequence != null) {
      if (sequence !== entry.sequence) continue
      copy = entry
      break
    }
    if (millis != null && entry.millis != null && millis !== entry.millis) continue
    if (entry.receivers.has(receiver)) {
      if (entry.receivers.get(receiver) === id) return true
    } else copy ??= entry
  }
  if (copy) {
    copy.receivers.set(receiver, id)
    copy.sequence ??= sequence
    copy.millis ??= millis
    return true
  }
  if (messages.size >= 1024) messages.delete(messages.keys().next().value)
  messages.set(Symbol(), { key, sequence, millis, receivers: new Map([[receiver, id]]), expires: now + ttl })
  return false
}

// 按 QQ 号操作时不能把注册表中的第一条历史记录当成当前实例。
export function selectInstance(rows, target, { profile, selected, stopping = false } = {}) {
  if (!target) return
  const exact = rows.find(row => row.id === target)
  const matches = exact ? [exact] : rows.filter(row => row.uin && String(row.uin) === target)
  if (!matches.length) {
    if (stopping || !/^[1-9][0-9]{3,9}$/.test(target))
      throw new Error("未找到对应账号，请查看 #Tong账号")
    return
  }
  const online = matches.find(row => row.online)
  if (exact && profile && exact.profile !== profile)
    throw new Error("指定实例的协议固定，切换协议请改用 QQ 号或不填实例 ID")
  const allowed = matches.filter(selected)
  if (!allowed.length || (online && !selected(online))) throw new Error("此实例不在 instanceIds 中")
  if (online) return online
  const available = allowed.filter(row => !row.transferSuspended)
  if (!available.length) throw new Error("实例已迁移并挂起，请先在管理台处理恢复")
  const candidates = available.filter(row => !profile || row.profile === profile)
  // 旧服务没有最近登录时间时，同等条件下优先较新创建的实例。
  const rank = row => [Number(Boolean(stopping && row.connected)), Number(Boolean(row.hasTickets)), row.lastLoginAt || 0]
  return candidates.reverse().sort((left, right) => {
    const a = rank(left), b = rank(right)
    return b[0] - a[0] || b[1] - a[1] || b[2] - a[2]
  })[0]
}
