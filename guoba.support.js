import { defaults, loadConfig, saveConfig } from "./core/config.js"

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
        { field: "enabled", label: "启用适配器", component: "Switch" },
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
        { field: "ignoreSelf", label: "忽略自身消息", component: "Switch" },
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
      ],
      async getConfigData() {
        const config = await loadConfig()
        return { ...config, password: "", oneBot: { ...config.oneBot, accessToken: "" } }
      },
      async setConfigData(data, { Result }) {
        try {
          const config = { ...(await loadConfig()) }
          for (const key of Object.keys(defaults)) {
            if (!Object.hasOwn(data, key)) continue
            if (key === "oneBot") continue
            if (key === "password" && !data.password) continue
            config[key] = data[key]
          }
          config.oneBot = { ...config.oneBot }
          for (const key of Object.keys(defaults.oneBot)) {
            const value = data[`oneBot.${key}`] ?? data.oneBot?.[key]
            if (value === undefined || (key === "accessToken" && !value)) continue
            config.oneBot[key] = value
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
