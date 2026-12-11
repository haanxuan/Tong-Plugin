# Tong-Plugin

为 TRSS-Yunzai 接入 Tong.Bot，支持 QQ 扫码登录、多账号管理和 OneBot v11 消息收发

> AI 许愿产品

## 安装与配置

需要 Node.js 20.11 及以上版本，以及已配置好签名服务的 Tong.Bot

1. 启动 Tong.Bot，完成管理台初始化
2. 将插件放入崽的 `plugins/Tong-Plugin` 目录
3. 编辑 `config/Tong.yaml`，填写管理账号和密码

```yaml
baseUrl: http://127.0.0.1:8080
username: "你的管理账号"
password: "你的管理密码"
defaultProtocol: Linux
permission: master
oneBot:
  url: ""
  accessToken: ""
```

修改 OneBot 地址、令牌等连接参数时，全局连接会重新建立

Tong.Bot 全部 QQ 账号共用一条全局反向 WebSocket 配置（`instanceId: "*"`），并由 Tong.Bot 自动应用到现有及后续账号

`oneBot.url` 留空会自动使用云崽的 `/OneBotv11` 入口。跨机器或容器部署时，填写 Tong.Bot 能访问到的 WS 地址，`accessToken` 需与崽的服务鉴权一致

## 使用

发送 `#QQ登录`，使用手机 QQ 摄像头 扫码登录

| 指令                            | 用途                     |
| ------------------------------- | ------------------------ |
| `#QQ登录` / `#Tong登录`         | 使用默认协议扫码登录     |
| `#QQ登录 Linux` / `#QQ登录 Mac` | 指定协议扫码登录         |
| `#QQ登录 QQ号/实例ID`           | 恢复已有账号登录         |
| `#Tong账号` / `#Tong状态`       | 查看 Linux、Mac 和总数量 |
| `#Tong下线 QQ号/实例ID`         | 停止账号并保留登录票据   |
| `#Tong帮助`                     | 查看帮助                 |

- 同一崽中的多个 Bot 收到同一条群命令时只处理一次，也可以 @指定 Bot 登录
- 登录失败后可重新发送命令，未成功登录的实例会自动清理
- 同一 QQ 请避免同时通过 ICQQ 等其他适配器接入
- 卸载插件不会停止已保存的 OneBot 连接，需要下线时请先使用 `#Tong下线`
- 兼容旧版 TRSS；旧版卸载插件后需重启云崽，才能停止后台配置同步

## 测试

在已安装依赖的 TRSS-Yunzai 根目录运行 `pnpm --dir plugins/Tong-Plugin test`，或进入插件目录运行 `pnpm test`  
测试使用临时配置和模拟服务，不需要管理账号或实际扫码
