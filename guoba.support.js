import { defaults, loadConfig, saveConfig } from "./core/config.js"

const group = label => ({ component: "SOFT_GROUP_BEGIN", label })

export function supportGuoba() {
  return {
    pluginInfo: {
      name: "Tong-Plugin",
      title: "Tong.Bot 适配器",
      description: "管理 API 扫码、密码登录，自动配置 OneBot 反向 WS，由 Yunzai OneBotv11 收发消息",
      isV3: true,
      isV2: false,
      icon: "mdi:qqchat",
    },
    configInfo: {
      schemas: [
        group("基础设置"),
        { field: "enabled", label: "启用适配器", component: "Switch" },
        {
          field: "localService",
          label: "本机托管 Tong.Bot",
          component: "Switch",
          bottomHelpMessage:
            "首次开启从 GitHub 官方安装到 data/TongBot，随云崽启停。仅支持 Windows / Linux x64，服务地址请填 http://127.0.0.1:端口。关闭后切回外部服务，保留本机数据。",
        },
        {
          field: "githubProxy",
          label: "GitHub 下载加速",
          component: "Input",
          bottomHelpMessage:
            "留空直连。安装和更新时，填写 https://mirror.example 会在完整下载网址前加前缀；填写 https://mirror.example/{path} 则替换 github.com 域名。请换成自己的反代地址。",
        },
        {
          field: "githubApiProxy",
          label: "GitHub API 加速",
          component: "Input",
          bottomHelpMessage:
            "留空直连 api.github.com。仅在版本查询受限时填写，格式同下载加速。该接口提供安装包校验值，请只使用可信的反代。",
        },
        {
          field: "baseUrl",
          label: "Tong.Bot 服务地址",
          component: "Input",
          bottomHelpMessage: "默认 http://127.0.0.1:8080；填写服务根地址，插件自动追加 /admin/api",
        },
        { field: "username", label: "管理账号", component: "Input" },
        {
          field: "password",
          label: "管理密码",
          component: "Input",
          componentProps: { type: "password", autocomplete: "new-password" },
          bottomHelpMessage: "不回显已保存密码；留空保留。清空请编辑 config/Tong.yaml",
        },
        group("本机 Tong.Bot 自动更新"),
        {
          field: "autoUpdate.mode",
          label: "发现新版本时",
          component: "Select",
          componentProps: {
            options: [
              { label: "仅通知（默认）", value: "notify" },
              { label: "更新但不重启，下次启动生效", value: "update" },
              { label: "更新并重启 Tong.Bot", value: "restart" },
              { label: "关闭自动检查", value: "off" },
            ],
          },
          bottomHelpMessage: "仅限本机托管。重启会短暂断开该服务的 QQ，不重启云崽。",
        },
        {
          field: "autoUpdate.intervalMinutes",
          label: "检查间隔（分钟）",
          component: "InputNumber",
          componentProps: { min: 1, max: 10080, precision: 0 },
          bottomHelpMessage: "启动 1 分钟后首次检查，之后默认每 360 分钟检查一次。",
        },
        {
          field: "autoUpdate.notifyIntervalSeconds",
          label: "通知发送间隔（秒）",
          component: "InputNumber",
          componentProps: { min: 1, max: 300, precision: 0 },
          bottomHelpMessage: "主人、私聊和群聊共用串行队列，上一条发送结束后默认等待 5 秒再发下一条。",
        },
        {
          field: "autoUpdate.targets",
          label: "更新通知目标",
          component: "GTags",
          componentProps: { allowAdd: true, allowDel: true },
          bottomHelpMessage: "留空通知所有主人。填写后仅通知指定目标，每项填写 private:QQ号 或 group:群号，可混用。",
        },
        group("账号登录"),
        {
          field: "defaultProtocol",
          label: "默认登录协议",
          component: "Select",
          componentProps: {
            options: [
              { label: "Linux", value: "Linux" },
              { label: "Mac", value: "Mac" },
            ],
          },
        },
        {
          field: "permission",
          label: "登录指令权限",
          component: "Select",
          componentProps: {
            options: [
              { label: "机器人主人", value: "master" },
              { label: "群主", value: "owner" },
              { label: "群管理员", value: "admin" },
              { label: "所有人", value: "all" },
            ],
          },
        },
        {
          field: "instanceIds",
          label: "接入实例 ID",
          component: "GTags",
          componentProps: { allowAdd: true, allowDel: true },
          bottomHelpMessage:
            "留空时插件指令可管理全部账号；填写后只限制插件指令操作范围，不限制 Tong.Bot 全局 WS。",
        },
        {
          field: "loginTimeoutSeconds",
          label: "扫码等待时间（秒）",
          component: "InputNumber",
          componentProps: { min: 1, max: 3600, precision: 0 },
        },
        group("滑块验证与 Ticket"),
        {
          field: "captchaAuto",
          label: "自动获取滑块 Ticket",
          component: "Switch",
          bottomHelpMessage:
            "默认通过第三方 Ticket 服务自动获取；接口不可用时自动回退为手动提交 ticket/randstr",
        },
        {
          field: "captchaPollIntervalMs",
          label: "自动 Ticket 轮询间隔（毫秒）",
          component: "InputNumber",
          componentProps: { min: 100, max: 3600000, precision: 0 },
          bottomHelpMessage: "默认 2500 毫秒（2.5 秒）；仅影响自动 Ticket 查询与网络失败重试，不影响 QQ 登录状态轮询",
        },
        {
          field: "captchaTimeoutSeconds",
          label: "自动 Ticket 等待时间（秒）",
          component: "InputNumber",
          componentProps: { min: 10, max: 300, precision: 0 },
          bottomHelpMessage: "仅在自动获取开启时生效",
        },
        {
          field: "captchaRetry",
          label: "自动 Ticket 网络失败重试次数",
          component: "InputNumber",
          componentProps: { min: 0, max: 10, precision: 0 },
        },
        {
          field: "captchaApiUrl",
          label: "Ticket 接口地址",
          component: "Input",
          bottomHelpMessage:
            "自动获取滑块 Ticket 的接口根地址，插件会追加 ?key=QQ号；支持 http/https 和端口，不能带账号或查询参数",
        },
        {
          field: "captchaPageBase",
          label: "Ticket 验证页地址",
          component: "Input",
          bottomHelpMessage:
            "发给用户完成的验证页根地址，插件会追加原验证链接的参数；需 https，不能带端口、账号或查询参数",
        },
        group("OneBot 连接"),
        {
          field: "oneBot.url",
          label: "全局 OneBot 反向 WS 地址",
          component: "Input",
          bottomHelpMessage:
            "Tong.Bot 使用一条全局配置自动适配全部账号；留空自动使用 Yunzai server.url 对应的 /OneBotv11 地址，跨机器或容器需填写 Tong.Bot 可访问的地址",
        },
        {
          field: "oneBot.accessToken",
          label: "OneBot Access Token",
          component: "Input",
          componentProps: { type: "password", autocomplete: "new-password" },
          bottomHelpMessage: "留空保留已保存值；自动地址可继承 Yunzai 的 Bearer 鉴权",
        },
        {
          field: "oneBot.name",
          label: "OneBot 连接名",
          component: "Input",
          bottomHelpMessage: "默认 Yunzai-Tong；插件仅维护 Tong.Bot 的同名全局反向 WS 连接",
        },
        { field: "ignoreSelf", label: "忽略自身消息", component: "Switch" },
        group("网页登录"),
        {
          field: "webLogin.enabled",
          label: "启用网页登录服务",
          component: "Switch",
          bottomHelpMessage: "开启后在下方配置的独立监听地址与端口提供网页扫码/密码登录入口；保存后自动生效",
        },
        {
          field: "webLogin.host",
          label: "网页登录监听地址",
          component: "Input",
          bottomHelpMessage: "默认 127.0.0.1（仅本机访问）；对外开放请设为 0.0.0.0 并建议设置访问口令",
        },
        {
          field: "webLogin.port",
          label: "网页登录监听端口",
          component: "InputNumber",
          componentProps: { min: 1, max: 65535, precision: 0 },
          bottomHelpMessage: "默认 8087；独立于 Yunzai 与 Tong.Bot 端口",
        },
        {
          field: "webLogin.accessToken",
          label: "网页登录访问口令",
          component: "Input",
          componentProps: { type: "password", autocomplete: "new-password" },
          bottomHelpMessage: "可选；不回显已保存口令，留空保留。清空请编辑 config/Tong.yaml",
        },
        {
          field: "webLogin.allowedOrigins",
          label: "网页登录允许跨域来源",
          component: "GTags",
          componentProps: { allowAdd: true, allowDel: true },
          bottomHelpMessage: "仅外置静态前端跨域调用 API 时需要，如 https://login.example.com 或 *；内置页面同源访问无需填写",
        },
        {
          field: "webLogin.sessionTtlSeconds",
          label: "网页登录会话有效期（秒）",
          component: "InputNumber",
          componentProps: { min: 60, max: 86400, precision: 0 },
          bottomHelpMessage: "默认 900 秒；未完成登录的会话超时后自动取消",
        },
        {
          field: "webLogin.maxSessions",
          label: "网页登录最大会话数",
          component: "InputNumber",
          componentProps: { min: 1, max: 200, precision: 0 },
          bottomHelpMessage: "默认 20；包含仍在保留期内的已结束会话",
        },
      ],
      async getConfigData() {
        const config = await loadConfig()
        return {
          ...config,
          password: "",
          oneBot: { ...config.oneBot, accessToken: "" },
          webLogin: { ...config.webLogin, accessToken: "" },
        }
      },
      async setConfigData(data, { Result }) {
        try {
          const config = { ...(await loadConfig()) }
          for (const key of Object.keys(defaults)) {
            if (!Object.hasOwn(data, key)) continue
            if (["oneBot", "webLogin", "autoUpdate"].includes(key)) continue
            if (key === "password" && !data.password) continue
            config[key] = data[key]
          }
          config.autoUpdate = { ...config.autoUpdate }
          for (const key of Object.keys(defaults.autoUpdate)) {
            const value = data[`autoUpdate.${key}`] ?? data.autoUpdate?.[key]
            if (value !== undefined) config.autoUpdate[key] = value
          }
          config.oneBot = { ...config.oneBot }
          for (const key of Object.keys(defaults.oneBot)) {
            const value = data[`oneBot.${key}`] ?? data.oneBot?.[key]
            if (value === undefined || (key === "accessToken" && !value)) continue
            config.oneBot[key] = value
          }
          config.webLogin = { ...config.webLogin }
          for (const key of Object.keys(defaults.webLogin)) {
            const value = data[`webLogin.${key}`] ?? data.webLogin?.[key]
            if (value === undefined || (key === "accessToken" && !value)) continue
            config.webLogin[key] = value
          }
          await saveConfig(config)
          return Result.ok({}, "Tong 配置 已保存")
        } catch (err) {
          return Result.error(err.message)
        }
      },
    },
  }
}
