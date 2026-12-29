# 领取成功通知

Z·SWITCH Community 可以在领取成功后向钉钉、微信 PushPlus 或 QQ 官方机器人发送通知。

通知配置位于「设置 → 消息通知」。三个渠道相互独立，可以同时启用；默认全部关闭。

## 支持的渠道

### 钉钉群机器人

准备以下信息：

- 钉钉自定义机器人的完整 Webhook 地址。
- 如果机器人安全设置启用了「加签」，填写对应的 `SEC` 加签密钥。

程序只接受钉钉官方 HTTPS Webhook 地址。通知标题会包含 `ZCode`，因此如果机器人启用了「自定义关键词」安全设置，请将 `ZCode` 加入关键词列表。

### 微信 PushPlus

准备 PushPlus 用户 Token 或消息 Token。程序通过 PushPlus 官方 `/send` 接口发送到微信渠道，Token 只放在 HTTPS 请求体中。

PushPlus 账号需要满足平台当前的实名认证和接口调用要求，具体以 [PushPlus 官方文档](https://www.pushplus.plus/push1.html) 为准。

### QQ 官方机器人

准备以下信息：

- QQ 开放平台机器人 `AppID`。
- QQ 开放平台机器人 `AppSecret`。
- 接收方 `OpenID`。
- 接收类型：私聊或群聊。

QQ 的 `OpenID` 不是普通 QQ 号。私聊使用该机器人对应的 `user_openid`，群聊使用 `group_openid`；不同机器人之间的 OpenID 不能混用。机器人和接收方还必须允许主动消息，群聊时机器人必须已经加入目标群并允许主动发言。

程序使用 QQ 官方 OpenAPI：

- 获取 AccessToken：`https://api.bot.qq.com/app/getAppAccessToken`
- 私聊消息：`/v2/users/{user_openid}/messages`
- 群聊消息：`/v2/groups/{group_openid}/messages`

AccessToken 只保存在内存中，不写入凭证库、设置文件或日志。只有 QQ 返回明确的 `err_code=40011027`（AccessToken 无效或过期）时，程序才会刷新令牌并重发当前消息一次。

## 配置和测试

每个渠道卡片都支持：

- 启用或关闭渠道；
- 填写并保存必要参数；
- 手动发送测试推送；
- 清除已保存凭证。

「测试推送」会实际向对应平台发送一条测试消息，请确认目标地址或接收方无误后再点击。

敏感字段不会在设置状态中回显。输入框留空保存时，后端会保留已保存值；如需删除凭证，请使用「清除凭证」。已配置的 QQ 机器人会提供「保持已保存类型」选项，避免重新打开设置后把原本的群聊目标误改为私聊。

## 什么时候发送通知

- 手动领取单个套餐成功：立即发送一条通知。
- 「全部领取」、自动领取和每周定时领取：本轮结束后，每个启用渠道发送一条成功汇总。
- 同一轮没有确认成功的领取：不发送。
- 领取等待超时后才到达的迟到回执：不补发通知。
- 领取失败、验证码人工验证和重试中的状态：当前版本不发送外部通知。

通知发送是尽力而为的。网络错误、平台拒绝或限流不会回滚领取结果，也不会阻塞下一个账号领取。除 QQ 令牌明确过期外，不会自动重发通知，避免对端已收到但本地超时导致重复消息。

## 凭证安全

- 钉钉 Webhook、加签密钥、PushPlus Token、QQ AppID/AppSecret/OpenID 只保存在操作系统凭证库。
- 普通 `settings.json` 只保存渠道启用状态，不保存敏感值。
- 凭证不会进入账号库、账号备份或 `.zsb` 导出文件。
- 凭证不会写入日志，也不会传回前端状态对象。
- Windows 使用 Windows Credential Manager；macOS 使用 Keychain；Linux 使用 Secret Service。Linux 桌面环境需要提供可用的 Secret Service，否则程序会提示凭证库不可用，不会改用明文文件。

企业微信、OneBot/NapCat、PushPlus QQ 渠道和 Windows 系统通知不在当前版本范围内。
