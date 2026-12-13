import { ctx } from "../core/context.js"
import { translateStatus } from "../core/errors.js"
import { defaults, loadConfig, profiles } from "../core/config.js"
import TongRuntime from "../core/runtime.js"
import { loginRequest } from "../core/login.js"
import { parsePasswordLogin } from "../core/verification.js"

export class TongCommand extends plugin {
  constructor() {
    super({
      name: "TongAdapter",
      dsc: "Tong.Bot 扫码、密码登录与 OneBot 连接管理",
      event: "message",
      priority: 1,
      rule: [
        {
          reg: /^#(?:QQ|Tong)登录(?:\s[\s\S]*|[0-9]+:[\s\S]*)?$/i,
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
          reg: /^#Tong验证(?:\s[\s\S]*)?$/i,
          fnc: "Verify",
          get permission() {
            return ctx.config?.permission ?? defaults.permission
          },
        },
        {
          reg: /^#Tong取消登录$/i,
          fnc: "CancelLogin",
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

  async execute(
    action,
    errorPrefix = "Tong 操作失败：",
    { quote = true, continuation = false } = {},
  ) {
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
      await (ctx.runtime ? ctx.runtime.run(run, { continuation }) : run(ctx.adapter))
    } catch (err) {
      if (err.name !== "AbortError")
        await this.reply(`${err.qqLoggedIn ? "" : errorPrefix}${translateStatus(err)}`, quote)
    }
    return true
  }

  Login() {
    const input = String(this.e.msg).replace(/^#(?:QQ|Tong)登录\s*/i, "")
    const passwordLogin = input.includes(":")
    if (passwordLogin && this.privateLogin())
      return this.reply("密码登录和验证请私聊机器人或在本机终端操作", false)
    const request = loginRequest(this.e)
    if (!request) return true
    return this.execute(
      async adapter => {
        if (passwordLogin) {
          const credentials = parsePasswordLogin(this.e.msg)
          await adapter.login({ ...credentials, ...request }, message => this.reply(message, false))
          return
        }
        const args = input.trim().split(/\s+/).filter(Boolean)
        let target = "",
          protocol
        for (const arg of args) {
          if (
            /^(linux|mac|macos|linux-x64-3\.2\.35-54395|macos-x64-7\.0\.3-54395)$/i.test(arg) &&
            !protocol
          )
            protocol = arg
          else if (!target) target = arg
          else
            throw new Error(
              "格式：#QQ登录 [QQ号/实例ID] [Linux/Mac]，或 #QQ登录 [Linux/Mac] QQ号:密码",
            )
        }
        await adapter.login({ target, protocol, ...request }, message => this.reply(message, true))
      },
      "登录失败：",
      { quote: !passwordLogin, continuation: request.key },
    )
  }

  privateLogin() {
    return this.e.isGroup || (this.e.group_id !== undefined && this.e.group_id !== null)
  }

  Verify() {
    if (this.privateLogin()) return this.reply("密码登录和验证请私聊机器人或在本机终端操作", false)
    const request = loginRequest(this.e)
    if (!request) return true
    return this.execute(
      adapter =>
        adapter.verifyLogin(
          request.key,
          String(this.e.msg).replace(/^#Tong验证\s*/i, ""),
          message => this.reply(message, false),
        ),
      "验证失败：",
      { quote: false, continuation: true },
    )
  }

  CancelLogin() {
    if (this.privateLogin()) return this.reply("密码登录和验证请私聊机器人或在本机终端操作", false)
    const request = loginRequest(this.e)
    if (!request) return true
    return this.execute(adapter => adapter.cancelLogin(request.key), "取消失败：", {
      quote: false,
      continuation: true,
    })
  }

  List() {
    return this.execute(async adapter => {
      const rows = (await adapter.api.instances({ signal: adapter.controller.signal })).filter(
        row => adapter.selected(row),
      )
      let linux = 0,
        mac = 0
      for (const row of rows) {
        if (row.profile === profiles.Linux) linux++
        else if (row.profile === profiles.Mac) mac++
      }
      await this.reply(`Linux ${linux}\nMac ${mac}\n共 ${rows.length}`, true)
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
        throw new Error("此实例仍有登录任务，请等待任务结束后再下线")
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
        "#QQ登录QQ号:密码：私聊或终端密码登录",
        "#QQ登录 Mac QQ号:密码：指定协议密码登录，也支持 Linux",
        "#Tong验证 [验证码/操作]：查看或提交当前验证",
        "#Tong取消登录：取消当前密码登录任务",
        "#Tong账号 / #Tong状态：查看 Linux、Mac 和总数量",
        "#Tong下线 QQ号/实例ID：停止连接，保留票据",
      ].join("\n"),
      true,
    )
  }
}
