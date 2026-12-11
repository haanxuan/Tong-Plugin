import { ctx } from "../core/context.js"
import { translateStatus } from "../core/errors.js"
import { connectionStatusIndex } from "../core/onebot.js"
import { defaults, loadConfig } from "../core/config.js"
import TongRuntime from "../core/runtime.js"
import { loginRequest } from "../core/login.js"

export class TongCommand extends plugin {
  constructor() {
    super({
      name: "TongAdapter",
      dsc: "Tong.Bot 扫码登录与 OneBot 连接管理",
      event: "message",
      priority: 1,
      rule: [
        {
          reg: /^#(?:QQ|Tong)登录(?:\s.*)?$/i,
          fnc: "Login",
          get permission() {
            return ctx.config?.permission ?? defaults.permission
          },
        },
        {
          reg: /^#Tong(?:账号|状态)$/i,
          fnc: "List",
          get permission() {
            return ctx.config?.permission ?? defaults.permission
          },
        },
        {
          reg: /^#Tong下线(?:\s.*)?$/i,
          fnc: "Stop",
          get permission() {
            return ctx.config?.permission ?? defaults.permission
          },
        },
        {
          reg: /^#Tong帮助$/i,
          fnc: "Help",
          get permission() {
            return ctx.config?.permission ?? defaults.permission
          },
        },
      ],
    })
  }

  async init() {
    const { default: cfg } = await import("../../../lib/config/config.js")
    const runtime = new TongRuntime(await loadConfig(), Bot, cfg.server)
    // 旧版 TRSS 不会回收 init 资源，重新加载前主动停止旧实例。
    await ctx.runtime?.close()
    if (typeof this.addCleanup === "function")
      this.addCleanup(
        () => runtime.close(),
        () => runtime.start(true),
      )
    // 首次启动由 ListenerLoader.loadAdapter 加载；插件热加载时立即建立连接。
    try {
      runtime.start(Bot.stat.online === 2)
    } catch (err) {
      await runtime.close()
      throw err
    }
  }

  async execute(action, errorPrefix = "Tong 操作失败：") {
    try {
      const permission = ctx.config?.permission
      const run = async adapter => {
        if (!adapter) throw new Error("Tong 插件尚未初始化")
        if (permission !== ctx.config?.permission && !this.e?.isMaster)
          throw new Error("命令权限已更新，请重新发送命令")
        adapter.load()
        if (!adapter.active) throw new Error("Tong 适配器已禁用，请在配置中启用")
        await action(adapter)
      }
      await (ctx.runtime ? ctx.runtime.run(run) : run(ctx.adapter))
    } catch (err) {
      if (err.name !== "AbortError")
        await this.reply(`${err.qqLoggedIn ? "" : errorPrefix}${translateStatus(err)}`, true)
    }
    return true
  }

  Login() {
    const request = loginRequest(this.e)
    if (!request) return true
    return this.execute(async adapter => {
      const args = String(this.e.msg)
        .replace(/^#(?:QQ|Tong)登录/i, "")
        .trim()
        .split(/\s+/)
        .filter(Boolean)
      let target = "",
        protocol
      for (const arg of args) {
        if (
          /^(linux|mac|macos|linux-x64-3\.2\.35-54395|macos-x64-7\.0\.3-54395)$/i.test(arg) &&
          !protocol
        )
          protocol = arg
        else if (!target) target = arg
        else throw new Error("格式：#QQ登录 [QQ号/实例ID] [Linux/Mac]")
      }
      await adapter.login({ target, protocol, ...request }, message => this.reply(message, true))
    }, "登录失败：")
  }

  List() {
    return this.execute(async adapter => {
      const signal = adapter.controller.signal
      const [instances, connections] = await Promise.all([
        adapter.api.instances({ signal }),
        adapter.api.connections({ signal }),
      ])
      const rows = instances.filter(row => adapter.selected(row))
      const name = adapter.settings.name.toLowerCase()
      const connection = connections.find(
        item => item.instanceId === "*" && item.name.toLowerCase() === name,
      )
      const statusFor = connectionStatusIndex(connection)
      const messages = rows.map(row => {
        const status = statusFor(row.id)
        return [
          row.nickname || row.displayName,
          row.uin ? `QQ：${row.uin}` : "尚未绑定QQ",
          `协议：${row.profile}`,
          `QQ状态：${row.online ? "在线" : row.state}；实例：${row.id}`,
          `OneBot：${status ? status.state || "等待连接" : connection ? "等待连接" : "尚未配置"}`,
          ...(row.error ? [`登录错误：${translateStatus(row.error)}`] : []),
          ...(status?.error ? [`连接错误：${translateStatus(status.error)}`] : []),
          ...(adapter.syncErrors.size
            ? [`配置错误：${adapter.syncErrors.get("global") || adapter.syncErrors.get("service")}`]
            : []),
        ].join("\n")
      })
      await this.reply(
        messages.length ? messages.join("\n\n") : "Tong.Bot 暂无实例，发送 #QQ登录 开始扫码",
        true,
      )
    })
  }

  Stop() {
    return this.execute(async adapter => {
      const target = String(this.e.msg)
        .replace(/^#Tong下线/i, "")
        .trim()
      if (!target) throw new Error("格式：#Tong下线 QQ号/实例ID（保留登录票据）")
      const row = (await adapter.api.instances({ signal: adapter.controller.signal })).find(
        row => row.id === target || String(row.uin) === target,
      )
      if (!row || !adapter.selected(row)) throw new Error("未找到可操作的 Tong 实例")
      if (adapter.instanceLocks.has(row.id))
        throw new Error("此实例仍有扫码任务，请等待任务结束后再下线")
      await adapter.api.command(row.id, "stop")
      await adapter.syncAccounts()
      await this.reply("Tong 账号已停止，登录票据已保留", true)
    })
  }

  Help() {
    return this.reply(
      [
        "#QQ登录：默认协议新建实例，扫码登录",
        "#QQ登录 Linux / Mac：指定协议扫码",
        "#QQ登录 QQ号/实例ID：恢复已有实例登录",
        "#Tong账号 / #Tong状态：查看 QQ 和 OneBot 连接状态",
        "#Tong下线 QQ号/实例ID：停止连接，保留票据",
      ].join("\n"),
      true,
    )
  }
}
