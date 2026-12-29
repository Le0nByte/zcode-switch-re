# 领取成功通知实现计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在应用内配置钉钉、微信 PushPlus、QQ 官方机器人，并在领取成功后发送单笔通知或领取轮次汇总。

**Architecture:** Rust 后端管理渠道请求、OS 凭证库和受限 Tauri 命令；前端只暂存尚未保存的表单值，并把已由现有 waiter 确认的领取结果交给通知汇总器。领取主流程不等待通知，自动化使用假凭证库和模拟 HTTP，不实际发送外部消息。

**Tech Stack:** Tauri 2；Rust；keyring 3.6.3；ureq 2.12.1；hmac 0.12.1；url 2.5.8；现有 serde、serde_json、sha2、base64；原生 JavaScript；Node.js 测试。

**Spec:** [已确认的领取结果通知设计](../specs/2026-12-28-claim-notifications-design.md)

## Global Constraints

- 支持钉钉群机器人、微信 PushPlus、QQ 官方机器人；独立开关、可同时启用、默认关闭。企业微信、OneBot/NapCat、PushPlus QQ 不做。
- 手动单次成功立即推送；「全部领取」、自动领取、每周定时领取每轮每个已启用渠道最多汇总一条；无成功、超时后的迟到回执不推送。
- Rust 当前成功回执没有 `ok` 字段，失败回执为 `ok: false`。领取结果先经现有 `accountId + claimId` waiter 接受；不得要求 `ok === true` 才认定成功。
- 仅 QQ API 明确返回 `err_code=40011027`（AccessToken 无效或过期）时刷新并重发一次。HTTP 超时、其他 401/403、其它 API 错误不得重发。
- 凭证只进 OS 凭证库；普通 `settings.json` 只写开关。不得将密钥放进前端状态、日志、账号备份或 `.zsb`。OS 凭证库不可用时不降级成明文文件。
- 配置状态 IPC 不向前端返回凭证值；保存、测试、清除、发送命令限制调用窗口与来源。自动化不访问任何真实通知服务。
- 通知失败不等待、不影响领取结果、下一账号、锁释放或下一轮。通知载荷不含账号名、账号 ID、异常文本或任意 URL。
- 计划分批完成。不要提交或推送；不要触碰未跟踪的 `yarn.lock`、`.openidea/.gitignore`。

## 文件职责

- `src-tauri/src/notifications.rs`：渠道与凭证类型、配置状态、凭证库边界及模块导出。
- `src-tauri/src/notifications/vault.rs`：OS 凭证库实现、按账号数据目录隔离的条目标识。
- `src-tauri/src/notifications/{http,dingtalk,pushplus,qq}.rs`：模拟友好的 HTTP 传输与三个渠道实现。
- `src-tauri/src/store.rs`、`src-tauri/src/lib.rs`：非敏感开关、Tauri IPC、调用窗口校验和已有设置写入互斥。
- `src/locales/{zh,en}.js`、`src/settings.js`、`src/styles.css`：双语设置界面、遮罩输入和独立测试/清除操作。
- `src/claim-notifications.js`、`src/main.js`：仅处理 waiter 接受的领取成功回执，按单笔/轮次发摘要。
- `tests/` 与 `src-tauri/src/notifications/`：纯函数、假凭证库、假 HTTP 与 UI/领取行为测试。
- `docs/notifications.md`、`docs/notifications.en.md`、`README.md`、`README.en.md`：中英文配置说明和功能摘要。

## Review Focus

1. 系统凭证库被锁或不可用时，关闭渠道仍应能保存；删除失败必须明确表明「已关闭但凭证尚未清除」。（任务 1、4）
2. 凭证输入 URL 若能跳转到非平台域名，Webhook 密钥可能泄露；只允许 HTTPS 和钉钉官方 Webhook 主机，关闭重定向。（任务 2）
3. HTTP 200 但响应体报告业务失败时，不能显示推送成功；返回错误也不能把 URL、Token 或原始响应写入日志。（任务 2、3）
4. QQ 令牌刷新、设置修改与发送并发时，旧请求不得重填已失效缓存；只有 `40011027` 触发一次重发。（任务 3）
5. 缺失 `ok` 的真实 `ClaimOutcome` 是成功；错误回执、超时后回执、错账号/旧 `claimId`、缺失套餐名均不能通知。（任务 7、8）

---

### Task 1：建立凭证库与通知配置类型

**Files:**
- Create: `src-tauri/src/notifications.rs`
- Create: `src-tauri/src/notifications/vault.rs`
- Modify: `src-tauri/Cargo.toml`
- Modify: `src-tauri/Cargo.lock`
- Modify: `src-tauri/src/lib.rs`
- Test: `src-tauri/src/notifications/vault.rs` 内的单元测试

**Interfaces:**
- `NotificationChannel`: `DingTalk | PushPlus | Qq`，具有稳定的序列化名称与 keyring 条目名。
- `ProviderCredentials`: 三种渠道配置的 tagged enum：钉钉 `{ webhook_url, sign_secret? }`；PushPlus `{ token }`；QQ `{ app_id, app_secret, target_openid, target_kind }`，目标类型为 `C2c | Group`。
- `CredentialVault`: `get(channel, store_dir) -> Result<Option<ProviderCredentials>, VaultError>`、`set(channel, store_dir, credentials) -> Result<(), VaultError>`、`delete(channel, store_dir) -> Result<(), VaultError>`。
- `KeyringVault` 使用 service `com.zswitch.app`；用户名由渠道和 `SHA-256(Paths::store_dir())` 组成。一个渠道一条 JSON 凭证条目。凭证条目不包含 AccessToken。

- [x] **Step 1：写凭证库测试**
  - `vault_entry_isolated_by_store_dir_and_channel`：不同渠道或不同 `store_dir` 不能读到彼此凭证。
  - `delete_missing_entry_is_idempotent`：条目不存在时删除成功。
  - `vault_errors_never_include_secret_values`：假凭证库错误格式化不包含测试密钥。
- [x] **Step 2：运行测试确认失败**
  - Run: `cargo test --manifest-path src-tauri/Cargo.toml --lib notifications::vault`
  - Expected: FAIL，类型、凭证库 trait 和实现尚不存在。
- [x] **Step 3：接入 OS 凭证库并实现最小类型**
  - 在 `Cargo.toml` 使用 `keyring = { version = "3.6.3", default-features = false, features = ["apple-native", "windows-native", "linux-native-sync-persistent", "crypto-rust", "vendored"] }`。
  - 禁止 keyring 默认 mock store 用于产品构建；真实平台存储失败时返回脱敏的 `VaultError`，不写明文文件。
  - 在 `lib.rs` 注册 `mod notifications;`。
- [x] **Step 4：运行凭证库测试**
  - Run: `cargo test --manifest-path src-tauri/Cargo.toml --lib notifications::vault`
  - Expected: PASS；keyring 错误值和序列化测试 fixture 不包含真实凭证。

### Task 2：实现钉钉与 PushPlus 发送器

**Files:**
- Create: `src-tauri/src/notifications/http.rs`
- Create: `src-tauri/src/notifications/dingtalk.rs`
- Create: `src-tauri/src/notifications/pushplus.rs`
- Modify: `src-tauri/src/notifications.rs`
- Modify: `src-tauri/Cargo.toml`
- Modify: `src-tauri/Cargo.lock`
- Test: 各渠道模块内单元测试

**Interfaces:**
- `NotificationMessage { title: String, content: String }`。
- `HttpRequest { url: String, headers: Vec<(String, String)>, body: serde_json::Value, timeout: Duration }`。
- `HttpResponse { status: u16, body: serde_json::Value }`。
- `NotificationHttp::post_json(&self, request: &HttpRequest) -> Result<HttpResponse, HttpError>`；测试注入 fake，生产使用 `ureq 2.12.1`，每请求超时 10 秒、禁用 HTTP redirect。
- `send_dingtalk(credentials, message, transport) -> Result<(), NotifyError>`。
- `send_pushplus(credentials, message, transport) -> Result<(), NotifyError>`。

- [x] **Step 1：写 transport 与 DingTalk 测试**
  - `dingtalk_signature_uses_timestamp_secret_hmac_sha256_and_urlencoding`：固定时间戳和密钥生成确定性签名。
  - `dingtalk_rejects_non_https_or_non_official_webhook_host`：HTTP、用户信息、非官方主机和 fragment 均拒绝。
  - `dingtalk_business_error_is_not_success`：非 2xx 或 `errcode != 0` 的 2xx 响应均返回脱敏错误。
  - `dingtalk_text_includes_fixed_security_keyword`：发往 DingTalk 的标题包含固定 `ZCode` 关键词。
- [x] **Step 2：运行测试确认失败**
  - Run: `cargo test --manifest-path src-tauri/Cargo.toml --lib notifications::dingtalk`
  - Expected: FAIL，HTTP transport 和签名实现尚不存在。
- [x] **Step 3：实现 transport 和 DingTalk**
  - 加直接依赖 `hmac = "0.12.1"`、`url = "2.5.8"`；复用现有 `sha2` 和 `base64`。
  - 只向钉钉官方 HTTPS Webhook 主机发送；不得自动跟随重定向。
  - 配置加签密钥时按钉钉协议计算时间戳/HMAC-SHA256/Base64/URL encode；不配置时不签名。标题含固定关键词 `ZCode`，供用户选择钉钉关键词安全时匹配该关键词。
  - 将官方错误码映射成稳定错误种类；不透传 Webhook、签名、响应原文。
- [x] **Step 4：运行 DingTalk 测试**
  - Run: `cargo test --manifest-path src-tauri/Cargo.toml --lib notifications::dingtalk`
  - Expected: PASS；fake transport 确认签名参数和 JSON body。
- [x] **Step 5：写 PushPlus 测试并运行至 RED**
  - `pushplus_posts_token_in_json_not_url`：Token 只出现在 JSON body。
  - `pushplus_non_200_application_code_is_error`：非 `code=200` 视为失败。
  - Run: `cargo test --manifest-path src-tauri/Cargo.toml --lib notifications::pushplus`
  - Expected: FAIL，PushPlus sender 尚不存在。
- [x] **Step 6：实现 PushPlus 并运行测试**
  - 使用固定 `https://www.pushplus.plus/send`，POST JSON，`channel="wechat"`；不允许配置任意 endpoint。
  - Run: `cargo test --manifest-path src-tauri/Cargo.toml --lib notifications::pushplus`
  - Expected: PASS；transport fixture 中断言错误显示和 Debug 输出均不含 Token。

### Task 3：实现 QQ 官方机器人发送器

**Files:**
- Create: `src-tauri/src/notifications/qq.rs`
- Modify: `src-tauri/src/notifications.rs`
- Test: `src-tauri/src/notifications/qq.rs` 内单元测试

**Interfaces:**
- `QqTokenCache` 按 AppID 存放内存 AccessToken 与 `Instant` 过期时间；提供 `invalidate(app_id)`。
- `send_qq(credentials, message, transport, token_cache) -> Result<(), NotifyError>`。
- 获取令牌 `POST https://api.bot.qq.com/app/getAppAccessToken`；C2C `POST /v2/users/{openid}/messages`；群聊 `POST /v2/groups/{openid}/messages`。API 请求使用 `Authorization: QQBot <access_token>`。

- [x] **Step 1：写 QQ 测试**
  - `qq_fetches_and_reuses_token_until_60_seconds_before_expiry`：用注入时钟验证缓存和提前刷新。
  - `qq_uses_user_or_group_openid_route_and_plain_text_payload`：C2C 和 group 路径及 `msg_type=0` body 正确。
  - `qq_refreshes_and_resends_once_only_for_40011027`：刷新后最多第二次 POST。
  - `qq_does_not_retry_other_http_or_business_errors`：40012001、普通 401/403、限流和网络超时均不重发。
  - `qq_configuration_change_invalidates_old_token_cache`：新旧配置不能串用。
  - `late_token_response_cannot_refill_invalidated_cache`：配置更新后返回的旧 token 请求不得重新写入 cache。
- [x] **Step 2：运行测试确认失败**
  - Run: `cargo test --manifest-path src-tauri/Cargo.toml --lib notifications::qq`
  - Expected: FAIL，QQ sender/cache 尚不存在。
- [x] **Step 3：实现 token cache 和 QQ sender**
  - AccessToken 的 `expires_in` 同时接受官方 JSON 数字或数字字符串；到期前 60 秒刷新。
  - 仅在 JSON `err_code == 40011027` 时刷新并重发一次；不根据可变 `message` 字符串或泛化的 401/403 判断。
  - AccessToken 不写入 keyring、设置或日志；配置更换、关闭和清除时失效缓存。
- [x] **Step 4：运行 QQ 测试**
  - Run: `cargo test --manifest-path src-tauri/Cargo.toml --lib notifications::qq`
  - Expected: PASS；所有 API 交互仅由 fake transport 记录，无真实请求。

### Task 4：接通安全 IPC 和渠道状态

**Files:**
- Modify: `src-tauri/src/store.rs`
- Modify: `src-tauri/src/lib.rs`
- Modify: `src-tauri/src/notifications.rs`
- Test: Rust 单元测试（同模块）

**Interfaces:**
- `notification_status(window) -> Result<NotificationStatus, String>`：仅 settings window；可在 Rust 内检查 keyring 条目是否存在，但只返回 enabled/configured/available，不把秘密返回前端。
- `notification_save(window, channel, credentials) -> Result<NotificationStatus, String>`：仅 settings；空白敏感输入保留旧值，先验证再写 OS 凭证库。
- `notification_set_enabled(window, channel, enabled) -> Result<NotificationStatus, String>`：开启前校验凭证完整且 keyring 可读；单独关闭不要求凭证库可用。
- `notification_clear(window, channel) -> Result<NotificationStatus, String>`：先持久化关闭，再删除凭证；删除失败返回「已关闭，凭证尚未清除」的稳定错误，便于用户重试。
- `notification_test(window, channel) -> Result<(), String>`：仅 settings；用已保存凭证发送固定测试消息，不改变开关。
- `notification_send_claim_summary(window, summary) -> Result<(), String>`：仅 main；只接受成功数、套餐名与时间，不接收 URL、HTTP headers、账户对象或任意正文。

- [x] **Step 1：写配置/调用方测试**
  - `notification_commands_allow_only_expected_window_and_origin`：settings 操作拒绝 main/captcha/外部来源；发送只允许 main。
  - `notification_status_never_serializes_credentials`：序列化状态不含 fake secret/webhook/token/openid。
  - `notification_credentials_are_outside_settings_and_account_exports`：秘密只存在凭证库，不进入 settings 或账号备份序列化。
  - `blank_secret_fields_preserve_saved_credentials`：空白 secret 不覆盖已存在的凭证。
  - `legacy_settings_default_notifications_off`：旧 settings 可读，新开关默认关闭。
  - `notification_clear_saves_disabled_state_before_vault_delete`：vault 删除失败后依然关闭并准确报告未清除。
  - `notification_config_reads_do_not_overwrite_other_settings`：通知与 gateway 设置写入有共同短锁，旧 settings 快照不覆盖新开关。
- [x] **Step 2：运行测试确认失败**
  - Run: `cargo test --manifest-path src-tauri/Cargo.toml --lib notification_`
  - Expected: FAIL，commands/status model 尚不存在。
- [x] **Step 3：实现配置 IPC 和 settings 读改写**
  - 在 `Settings` 增加三个 `#[serde(default)] Option<bool>` channel 开关与默认 false accessor；普通设置文件不增加凭证字段。补测试 `legacy_settings_default_notifications_off`：旧设置 JSON 可读，三个开关默认关闭。
  - 通过注入 `CredentialVault` 的生产实现读写 keyring；对 vault 操作使用 `spawn_blocking`，settings 改动使用 `store_guard()`。按渠道串行化凭证配置读写，短锁读出发送快照后释放锁再发网络请求。
  - 启用先确认凭证完整；修改已启用凭证时先关闭、替换配置、再按用户意图启用。QQ 配置变化、关闭或清除时使对应令牌缓存失效。
  - 给现有 `gateway_set` 的 settings 读改写加同一短锁，避免与通知开关并发保存时丢字段。
  - 命令注入 `tauri::WebviewWindow`，按 label 和精确本地 origin 校验；生产允许 `tauri://localhost` / `http://tauri.localhost`，仅 debug build 允许 `http://127.0.0.1:5173`；拒绝 captcha/外站。不要把 `is_app_nav` 当 IPC 授权。
  - 所有通知错误返回双语稳定错误，不透传 keyring 错误、HTTP body、URL、Token 或 DTO Debug。
- [x] **Step 4：运行配置测试**
  - Run: `cargo test --manifest-path src-tauri/Cargo.toml --lib notification_`
  - Expected: PASS；旧 settings JSON 可读取，keyring 故障无明文降级，权限拒绝可测。

### Task 5：补充中英文设置文案

**Files:**
- Modify: `src/locales/zh.js`
- Modify: `src/locales/en.js`

- [x] **Step 1：为三个独立渠道、凭证字段、目标类型、保存/清除/测试、已配置/不可用/测试失败和 keyring 错误补齐同名双语键**
  - QQ UI 文案明确 OpenID 不是普通 QQ 号；目标类型为私聊或群聊。
  - 文案明确清空输入保留已保存值，清除需点独立清除按钮；测试按钮会实际发出测试消息。
- [x] **Step 2：运行 i18n 检查确认失败或定位缺键**
  - Run: `npm run check:i18n`
  - Expected: 当前缺少通知界面调用的新增键时 FAIL；补齐后不再有漏键或重复键。
- [x] **Step 3：验证中文和英文 key 集合**
  - Run: `npm run check:i18n`
  - Expected: PASS，所有新增 key 唯一且中英文一致。

### Task 6：实现应用内通知设置界面

**Files:**
- Modify: `src/settings.js`
- Modify: `src/styles.css`
- Create: `tests/notification-settings.test.mjs`

**Interfaces:**
- 状态由 `notification_status` 提供；保存、开关、清除、测试分别调用 Task 4 IPC。
- 表单内 secret 仅保留在 DOM 输入框，绝不放进 `state`、storage、url 或 console；状态响应只有 `enabled/configured/available`。

- [x] **Step 1：写设置界面行为测试**
  - `settings_render_three_independent_channels_and_correct_fields`。
  - `blank_secret_input_is_submitted_without_reading_back_saved_value`。
  - `test_button_calls_only_selected_provider_without_changing_enabled_state`。
  - `notification_status_error_does_not_fill_secret_fields`。
- [x] **Step 2：运行测试确认失败**
  - Run: `node --test tests/notification-settings.test.mjs`
  - Expected: FAIL，当前没有通知卡片和 IPC 操作。
- [x] **Step 3：实现设置卡片与交互**
  - 在定时领取区域后增加三个独立卡片；QQ 选择 c2c/group，默认 c2c。
  - 密钥输入用 password、autocomplete off、遮罩状态；保存空输入时由后端保留原凭证。清除需确认后调用 clear。
  - 渠道测试在 disabled 状态也可手动发测试消息，但不改变 enabled。
  - 在 `styles.css` 复用现有 settings/set-group/path-line 设计，不改公共页面布局。
- [x] **Step 4：运行 UI 测试**
  - Run: `node --test tests/notification-settings.test.mjs`
  - Expected: PASS；fixture 中使用 fake IPC 和假凭证，不触发真实网络。

### Task 7：实现成功摘要与通知轮次收集器

**Files:**
- Create: `src/claim-notifications.js`
- Create: `tests/claim-notifications.test.mjs`

**Interfaces:**
- `createClaimNotificationRound({ send, now = Date.now, onError = () => {} }) -> { add(acceptedReceipt), flush() }`。
- `add` 仅接收已通过 waiter 的回执；成功判定遵循现有契约：排除 `ok === false`，要求有效 `planName`。不要求成功回执有 `ok === true`。
- `flush` 对零成功无动作；否则只发一次 `{ successCount, planNames, claimedAt }`，不包含账号 ID、账号名或错误文本。同步抛出和 Promise reject 均经 `onError` 隔离。

- [x] **Step 1：写纯模块测试**
  - `round_uses_real_claim_outcome_without_ok_true`。
  - `round_omits_failures_and_invalid_receipts`。
  - `round_counts_same_account_multiple_plan_claims`。
  - `round_flushes_once_and_zero_success_does_not_send`。
  - `send_throw_or_rejection_does_not_escape_flush`。
- [x] **Step 2：运行测试确认失败**
  - Run: `node --test tests/claim-notifications.test.mjs`
  - Expected: FAIL，collector 尚不存在。
- [x] **Step 3：实现 collector 和纯数据汇总**
  - 汇总只保留去重后的套餐名称、成功笔数与单一领取时间；账号相关字段在入队时即丢弃。
  - 发送只调用一次，fire-and-forget；不做持久队列、网络重试或通知成功承诺。
- [x] **Step 4：运行纯模块测试**
  - Run: `node --test tests/claim-notifications.test.mjs`
  - Expected: PASS。

### Task 8：联动单笔、批量、自动和定时领取

**Files:**
- Modify: `src/main.js`
- Modify: `package.json`
- Modify: `scripts/test-claim-result.mjs`
- Modify: `tests/claim-notifications.test.mjs`

**Interfaces:**
- `performClaim(id, plan, auto = false, timeoutMs = 90000, onConfirmed = null)`：保持前三个现有位置参数不变；waiter 建立后立即订阅回执 Promise，再调用 `claim_start`；回调仅接收 waiter 接受且符合成功回执契约的结果。
- 发送摘要 IPC 固定为 `invoke("notification_send_claim_summary", { summary })`，只传 Task 7 的字段。Notification transport Promise 不被 claim loop await。

- [x] **Step 1：补实际 main.js 集成测试**
  - `single_claim_notifies_before_claim_start_rpc_resolves`。
  - `stale_wrong_account_and_late_timeout_results_do_not_notify`。
  - `claim_all_sends_one_success_only_summary`。
  - `auto_and_scheduled_round_do_not_double_send`。
  - `partial_success_still_flushes_once_when_round_stops`。
  - `notification_rejection_does_not_block_next_account_or_unlock_cleanup`。
- [x] **Step 2：运行测试确认失败**
  - Run: `node --test tests/claim-notifications.test.mjs`
  - Expected: 新增的 main.js 集成用例 FAIL，尚无领取入口接线。
- [x] **Step 3：接入领取入口**
  - 手动单笔通过 waiter Promise observer 立即触发，不等待 `claim_start` RPC 返回。
  - `claimAll`、`autoClaimTick` 各自持有本地 round collector，并在 `finally` 中只 flush 一次；同账号多个套餐各算一条成功领取。
  - scheduled 路径只复用 `autoClaimTick` 的 flush，`scheduledClaimRound` 不再二次发送。
  - 保留现有 claim timeout、cancel、interactive、cooldown、toast、调度窗口与 waiter 实现；设置超时后迟到事件不能进入通知轮次。
- [x] **Step 4：注册领取回归命令并运行**
  - 将 `tests/claim-notifications.test.mjs` 纳入 `package.json` 的 `test:claims`。
  - Run: `node --test tests/claim-notifications.test.mjs`
  - Expected: PASS，单笔与每轮行为均只按确认回执发送。
  - Run: `npm run test:claims`
  - Expected: PASS，已有 CAPTCHA、自动控制、领取结果和 scheduler 回归不受影响。

### Task 9：补充中文使用文档

**Files:**
- Create: `docs/notifications.md`
- Modify: `README.md`

- [x] **Step 1：写中文配置说明**
  - 说明三类渠道参数如何准备，QQ OpenID 与私聊/群聊差异，主动消息开关和 Linux Secret Service 要求。
  - 明确「测试推送」会真实发送；凭证留在 OS 凭证库且不进入账号备份；领取成功与通知送达互不影响。
  - README 功能列表增加通知摘要并链接详细说明；不放真实凭证或可复用 webhook 示例。
- [x] **Step 2：人工核对文档与当前设置项**
  - Expected: 每个字段、默认值、清除行为、QQ `40011027` 一次重发规则与实际实现一致。

### Task 10：补充英文功能说明

**Files:**
- Create: `docs/notifications.en.md`
- Modify: `README.en.md`

- [x] **Step 1：写英文说明并更新 README**
  - 覆盖与中文文档一致的渠道字段、QQ OpenID / C2C / group、凭证保护、主动消息要求、测试按钮真实发送和失败隔离。
  - 不放可复用凭证示例，README 链接到英文通知说明。
- [x] **Step 2：人工核对双语字段与行为一致**
  - Expected: 英文文档不承诺失败重试、不承诺送达，也不遗漏 Linux 安全存储前置条件。

### Task 11：整体验证与安全检查

**Files:**
- No source changes unless a check reveals a defect; fix it in the owning task and rerun its tests.

**Review gate:** 完成后由新鲜 code-reviewer 检查所有任务变更和本计划的安全重点；修复被验证的问题后再运行整体验证，不做推送或提交。

- [x] **Step 1：运行前端质量检查**
  - Run: `npm test`
  - Expected: PASS。
  - Run: `npm run test:claims`
  - Expected: PASS。
  - Run: `npm run check:i18n`
  - Expected: PASS。
  - Run: `npm run test:console`
  - Expected: PASS。
  - Run: `npm run build`
  - Expected: Vite build succeeds。
- [ ] **Step 2：运行 Rust 检查**
  - Run: `cargo fmt --manifest-path src-tauri/Cargo.toml -- --check`
  - Expected: PASS。
  - Run: `cargo test --manifest-path src-tauri/Cargo.toml --lib`
  - Expected: PASS。
  - Run: `cargo clippy --manifest-path src-tauri/Cargo.toml --lib -- -D warnings`
  - Expected: PASS。
- [x] **Step 3：检查安全与变更范围**
  - 确认没有真实密钥、Webhook URL、Token、账号数据；`settings.json` 序列化 fixture 不含秘密；没有真实渠道请求；没有改动 `.openidea/` 或 `yarn.lock`。
  - Run: `git diff --check`
  - Expected: PASS。
  - Run: `git status --short --untracked-files=all`
  - Expected: 仅有本计划涉及的文件，另保留已存在的 `yarn.lock` 和 `.openidea/.gitignore`；不提交。
