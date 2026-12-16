# Tong-Plugin

为 TRSS-Yunzai 接入 Tong.Bot，支持 QQ 扫码、账号密码登录、多账号管理和 OneBot v11 消息收发

> AI 许愿产品

## 安装与配置

需要 Node.js 20.11 及以上版本，以及已配置好签名服务的 Tong.Bot

1. 启动 Tong.Bot，完成管理台初始化
2. 将插件放入崽的 `plugins/Tong-Plugin` 目录
3. 在崽根目录运行 `pnpm install` 安装依赖
4. 编辑 `config/Tong.yaml`，填写管理账号和密码

```yaml
baseUrl: http://127.0.0.1:8080
username: "你的管理账号"
password: "你的管理密码"
defaultProtocol: Linux
permission: master
captchaAuto: true
captchaPollIntervalMs: 2500
captchaApiUrl: "https://captcha-nt-api.928100.xyz/"
captchaPageBase: "https://CapNT.928100.xyz/"
oneBot:
  url: ""
  accessToken: ""
webLogin:
  enabled: false
  host: "127.0.0.1"
  port: 8087
  accessToken: ""
  allowedOrigins: []
  sessionTtlSeconds: 900
  maxSessions: 20
```

修改 OneBot 地址、令牌等连接参数时，全局连接会重新建立

Tong.Bot 全部 QQ 账号共用一条全局反向 WebSocket 配置（`instanceId: "*"`），并由 Tong.Bot 自动应用到现有及后续账号

`oneBot.url` 留空会自动使用云崽的 `/OneBotv11` 入口。跨机器或容器部署时，填写 Tong.Bot 能访问到的 WS 地址，`accessToken` 需与崽的服务鉴权一致

## 使用

发送 `#QQ登录`，使用手机 QQ 摄像头 扫码登录

| 指令                                        | 用途                           |
| ------------------------------------------- | ------------------------------ |
| `#QQ登录` / `#Tong登录`                     | 使用默认协议扫码登录           |
| `#QQ登录 Linux` / `#QQ登录 Mac`             | 指定协议扫码登录               |
| `#QQ登录 QQ号/实例ID`                       | 恢复已有账号登录               |
| `#QQ登录123456:PWD` / `#Tong登录123456:PWD` | 密码登录，兼容空格             |
| `#QQ登录 Mac 123456:PWD`                    | 指定协议密码登录，也支持 Linux |
| `#Tong验证 [验证码/操作]`                   | 查看当前验证或提交结果         |
| `#Tong取消登录`                             | 取消当前会话的密码登录         |
| `#Tong账号` / `#Tong状态`                   | 查看 Linux、Mac 和总数量       |
| `#Tong下线 QQ号/实例ID`                     | 停止账号并保留登录票据         |
| `#Tong帮助`                                 | 查看帮助                       |

- 同一崽中的多个 Bot 收到同一条群命令时只处理一次，也可以 @指定 Bot 登录
- 登录失败后可重新发送命令；密码登录只清理本次新建且未成功的实例，已有实例保留
- 同一会话再次发送登录指令会继续当前任务，重新显示二维码或验证步骤；任务失效时先结束旧任务再重新开始。密码任务重启时需再次提供 `QQ号:密码`，插件不保存 QQ 密码。
- 同一 QQ 请避免同时通过其他适配器接入
- 卸载插件不会停止已保存的 OneBot 连接，需要下线时请先使用 `#Tong下线`
- 兼容旧版 TRSS；旧版卸载插件后需重启云崽，才能停止后台配置同步

## 测试

在已安装依赖的 TRSS-Yunzai 根目录运行 `pnpm --dir plugins/Tong-Plugin test`，或进入插件目录运行 `pnpm test`  
测试使用临时配置和模拟服务，不需要管理账号或实际扫码
