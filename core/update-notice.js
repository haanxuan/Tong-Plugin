import timers from "node:timers/promises"

const hints = {
  notify: "可由主人发送 #Tong更新 安装。",
  update: "将自动下载更新，当前进程不重启，下次启动时生效。",
  restart: "将自动更新并重启运行中的 Tong.Bot。",
}

export default class UpdateNotice {
  sent = new Map()
  queue = Promise.resolve()
  controller = new AbortController()
  nextAt = 0

  constructor(bot) {
    this.bot = bot
  }

  async getMasters() {
    const { default: cfg } = await import("../../../lib/config/config.js")
    return cfg.master
  }

  async recipients(targets) {
    if (targets.length)
      return targets.map(target => {
        const [type, id] = target.split(":")
        return { type, id, botId: null }
      })
    // 云崽的 sendMasterMsg 会在不同机器人之间并发。这里按主人去重并保留在线路由，
    // 不向离线账号排队，避免它们同时上线时集中补发。
    const recipients = new Map()
    for (const [botId, ids] of Object.entries(await this.getMasters())) {
      if (this.bot.uin && !this.bot.uin.some(id => String(id) === botId)) continue
      for (const id of ids) {
        if (!recipients.has(id)) recipients.set(id, { type: "private", id, botId })
      }
    }
    if (!recipients.size) throw new Error("没有可送达的主人，请检查云崽主人配置和在线账号")
    return [...recipients.values()]
  }

  // 跨批次共用队列；即使发送失败，也从本次投递结束后开始计时。
  announce(current, version, { mode, targets, notifyIntervalSeconds = 5 }) {
    const { signal } = this.controller
    const message = `Tong.Bot 发现新版本：${current} → ${version}\n${hints[mode]}\nhttps://github.com/Tong068/Tong.Bot/releases/tag/${version}`
    this.queue = this.queue.then(async () => {
      signal.throwIfAborted()
      for (const { type, id, botId } of await this.recipients(targets)) {
        const key = `${type}:${id}`
        if (this.sent.get(key) === version) continue
        // 使用单调时钟，避免系统校时导致跳过间隔或长时间停发。
        const remaining = Math.ceil(this.nextAt - performance.now())
        if (remaining > 0) await timers.setTimeout(remaining, undefined, { signal })
        signal.throwIfAborted()
        try {
          if (botId && this.bot.uin && !this.bot.uin.some(value => String(value) === botId))
            throw new Error("发送账号已离线")
          const result = type === "group"
            ? await this.bot.sendGroupMsg(botId, id, message)
            : await this.bot.sendFriendMsg(botId, id, message)
          if (result == null || result === false) throw new Error("消息未送达")
          this.sent.set(key, version)
        } catch (err) {
          this.bot.makeLog("warn", `Tong.Bot 更新通知发送失败（${key}）：${err.message}`, "Tong")
        } finally {
          this.nextAt = performance.now() + notifyIntervalSeconds * 1000
        }
      }
    }).catch(err => {
      if (!signal.aborted) this.bot.makeLog("warn", `Tong.Bot 更新通知失败：${err.message}`, "Tong")
    })
    return this.queue
  }

  cancel() {
    this.controller.abort()
    this.controller = new AbortController()
    // 已交给云崽的消息不能撤回，卸载时等待这次发送结束再切换实例。
    return this.queue
  }
}
