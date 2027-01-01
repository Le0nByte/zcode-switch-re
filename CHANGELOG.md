# Changelog

## v1.7.7 (2027-01-01)

### 修复

- **自动领取遇限流不再中途停住**：遇到 HTTP 429 时按 3 秒、8 秒、15 秒退避并在当前轮次重试，不再一次 429 就把账号冷却 10 分钟并跳过剩余账号。
- **定时领取可靠性**：定时窗口不再被此前自动领取留下的账号冷却整批跳过；限流和临时网络错误会在 10 分钟窗口内继续重试，只有真正需要人工验证码时才停止，并在窗口结束前给出明确提示。
- **ZCode 客户端手动领取也能显示**：刷新额度检测到账号出现新的已领套餐时，会显示领取提示并调用已配置的通知渠道，同时避免应用内领取触发重复通知。
- **领取执行日志**：新增 `~/.zcode-switch/claim-events.jsonl`，记录每轮以及每个账号的执行结果（`no_plan` / `preview_error` / `claimed` / `manual_required` / `claim_failed` / `claim_timeout` 等）、429 重试次数、冷却账号与错误摘要；不记录任何 token。
- **调度健壮性**：自动领取与定时领取共用逐账号日志和失败结果字段，便于后续核对“为什么只领了一部分”。

### 验证

- `npm test`：65 passed；`npm run test:claims`：39 passed；`npm run check:i18n`：441 键；`npm run test:console`、`npm run build`：通过。
- `cargo test --lib`：190 passed、2 ignored（本机 GNU 工具链需将 Windows PowerShell 与 mingw64 目录加入 PATH）。
- 本机 `cargo build` 在 GNU 链接阶段受既有环境限制（`export ordinal too large`）未完成二进制实跑；发布构建由 GitHub Actions 流水线验证。
- `cargo fmt --check` 与 `cargo clippy -D warnings` 仍受既有仓库格式与 lint 问题阻塞。

### 提交记录

- `a7e051d` fix(claim): 自动领取遇 429 退避重试
- `13272eb` fix(claim): 记录每账号领取执行明细
- `f7809a6` fix(claim): 修复定时领取重试并提示外部领取

## v1.7.6 (2026-12-29)

### 新增

- **zcode2api 明文导出**：账号菜单「导出账号（zcode2api 明文）」、设置 → 账号库「导出全部（zcode2api 明文）」以及 CLI `export-zcode2api --id <id> --out <file.json>` / `export-all-zcode2api --out <file.json>`，在危险确认后输出可直接导入 zcode2api 的 `zcode2api-accounts` v1 JSON；原加密 `.zsb` 导出与导入保持不变。
  - 支持 `zai`、`bigmodel`、`zai_cn`（含关联 BigModel）凭据映射；`enc:v1` 凭据自动解密，`enc:v2` / 无法解密 / 身份不一致 / 字段越界 / 缺少必需 token 时整批失败并指出账号，不写半成品。
  - 明文只由 Rust 后端原子写入用户选择的 `.json`，不返回前端、不写日志；Unix 下权限尽量限制为 0600；单批 1–10000 个账号、文件不超过 30 MiB。
- **发布流水线**：macOS 改为单个 arm64 任务内顺序构建 arm64 与 x64 DMG，避免同时调度两个 macOS 任务时原生构建排队超时被取消。

### 修复

- **通知设置交互**：填写通知配置后可直接打开渠道开关（先保存再启用），不需要先点保存；保存后原地更新状态，不再重绘设置页并清空刚输入的内容；已配置字段显示占位提示且不回显密钥。

### 验证

- `npm test`：53 passed；`npm run check:i18n`：438 键；`npm run test:console`、`npm run build`：通过。
- `cargo test --lib`：189 passed、2 ignored（本机 GNU 工具链需将 Windows PowerShell 与 mingw64 目录加入 PATH）。
- 本机 `cargo build` 在 GNU 链接阶段受既有环境限制（`export ordinal too large`）未完成二进制实跑；CLI 子命令通过 Rust 单元测试覆盖参数与输出，发布构建由 GitHub Actions 流水线验证。
- `cargo fmt --check` 与 `cargo clippy -D warnings` 仍受既有仓库格式与 lint 问题阻塞。

### 提交记录

- `e781d97` feat: 支持导出 zcode2api 明文账号文件
- `5b3d3d1` fix(notify): 填写配置后直接启用并保留表单输入
- `d2b17a2` fix(ci): macOS 双架构改为单任务顺序构建

## v1.7.5 (2026-12-29)

### 新增

- **领取成功通知**：设置中可配置钉钉群机器人、微信 PushPlus、QQ 官方机器人；支持单笔及时通知与批量/自动/定时领取汇总。
- **通知凭证保护**：通知密钥保存在 Windows Credential Manager、macOS Keychain 或 Linux Secret Service，不进入账号备份或 `.zsb` 导出。

### 修复与兼容

- **Windows Rust 构建基线**：升级并锁定 `tauri-build` 2.8.1，兼容新版 Cargo 的 build 输出目录布局。
- **QQ 推送安全与稳定性**：仅在官方令牌过期错误时刷新并重发一次；推送失败不影响领取。

### 验证

- `npm test`：39 passed；`npm run test:claims`：39 passed。
- `npm run check:i18n`、`npm run test:console`、`npm run build`：通过。
- `cargo test --lib`：172 passed、2 ignored（本机运行时需将 Windows PowerShell 目录加入 PATH）。
- `cargo fmt --check` 与 `cargo clippy -D warnings` 仍受既有仓库格式和 lint 问题阻塞。

## v1.7.4 (2026-12-27)

首个通过 GitHub Actions 全平台构建并发布的社区版本：Windows x64（安装包 / 便携版）、macOS arm64 + x64（DMG）、Linux（deb / AppImage）。

### 新增

- **每周定时领取**：设置 → 定时领取，可设星期与时间（默认周五 21:00，本机时区）。到点自动刷新并领取；无套餐时在 10 分钟恢复窗口内每 60 秒重试；支持「立即领取一次」；配置持久化，重启后重排；应用在触发时刻后 10 分钟内启动会自动补跑。
- **登录流程（v1.7.3 起）**：添加账号使用系统默认浏览器；内嵌 login WebView 已移除；保留复制链接 / 手动回调兜底。

### 修复

- **切换账号后多出「自动备份」**：ZCode 4.2+ 的 live 凭据已迁移到 `enc:v2:os:`（系统 Keychain 加密），而切换器只支持 v1 / 明文。`is_logged_in` / `account_jwt_expired` / `account_identity` 在解不开 v2 时 fail-open，`find_same_login` 又只比较整份 hash 与可解密身份，导致同一用户的 v2 live 被误判为“新的未保存账号”，被 `auto_preserve` 存成 `自动备份`。
  - 现在从明文 `project-key-location:v2` 提取稳定用户 id（JWT / user_info 回退），用于 `find_same_login`、`switch_to` 的 `already`、`get_state` 的 active/已选、`auto_preserve`、`sync_live_back_to_source`、`capture_current`、`update_account_from_live`。
  - v2 不可读时 fail-closed：不自动备份、不用 v2 覆盖可读账号、手动保存/同步明确提示暂不支持。
  - 当前账号优先选可读、有身份/config 的已保存账号，避免 v2 备份与目标同时 active。
  - 已过期的 live 不再自动保全；自动备份名改为本地化「自动备份 MM-DD HHMM」。
- **展开额度区看不全**：单套餐也显示套餐头（等级 / 名称 / 有效期）；保留完整模型名（`GLM-5.4` 不再被截成 `5.4`）；额度条加高到 18px；账号元信息换行，邮箱与额度摘要不再被省略。
- **Windows 发布**：修复 `scripts/tauri.mjs` 在 Windows 上把 `Path` 当成 `PATH`、覆盖原 PATH，导致 Tauri `beforeBuildCommand` 找不到 `npm`；并启用 `windows-sys` 的 `Win32_UI_WindowsAndMessaging` feature，修复 `ShellExecuteW` 在 Windows 上编译失败。
- **低严重度清理**：重复 `m.claimCancelled` i18n 键、5 秒轮询重复 `get_state`、login WebView 死代码与相关 i18n、登录代理旧设置文案。

### 界面

- 主窗口改为「固定顶栏 + 单一滚动内容区」，账号列表不再被顶部横幅 / 工具栏挤成很窄的独立滚动框。
- 设置齿轮移到顶栏；工具栏只保留账号操作；网关开关 / 复制移入网关栏；概览收敛为 4 个统计卡。
- 搜索 / 筛选 / 排序改 CSS Grid；账号行名称与元信息独立截断，徽章和操作按钮永不被挤掉。
- 设置页统一间距、增加页头；440 宽无横向裁切，定时 / 网关按钮成组换行；登录弹窗与菜单限高滚动。

### 验证

- `cargo test --lib`：136 passed（含 v2 稳定 id 匹配、v2 不自动保全、过期不保全等回归）。
- `npm test`：23 passed（含 9 个定时领取调度测试）。
- `npm run build`、`npm run check:i18n`（394 键）、`npm run test:flow`（5/5）、`npm run test:console`。
- CI：GitHub Actions `Release` 全平台构建（见本次 Release 页面与 Actions 运行记录）。

### 提交记录

- `8115eb5` fix(build): 启用 Win32_UI_WindowsAndMessaging，修复 Windows ShellExecuteW 编译失败
- `bc4e26a` fix(state): 当前账号优先选可读的已保存账号，避免 v2 备份与目标同时 active
- `a1b7dfa` fix(switch): 用 project-key-location 稳定用户 id 匹配 v2 凭据，避免自动备份重复账号
- `167afef` fix(switch): 不自动保全已过期的 live 登录，自动备份名本地化
- `54b0639` fix(ui): 展开额度区显示完整套餐头与模型名，账号元信息换行
- `220935f` feat(ui): 重构布局与间距，单滚动容器，修复窄窗重叠与裁切
- `c322ee9` feat(claim): 定时领取支持立即执行一次
- `713186b` chore(release): 1.7.4
- `3806ea6` feat(claim): 每周定时领取，支持周五 21:00 抢 ZCODE WEEKEND BUILD
- `f03acc9` fix(build): Windows 发布时保留 Path，修复 beforeBuildCommand 找不到 npm

### 限制

- v2 凭据当前可识别 / 匹配，但 v2-only 账号的昵称与额度仍需要系统 Keychain 解密；本版未读取 Keychain。
- 旧版本已经写入的 `自动备份` 行不会自动删除；确认是同一用户的重复副本后可手动删除。

## v1.7.3 (2026-12-27)

- 合并上游 `pjpv/zcode-switch` 全部 12 个待合并 PR（#7 / #20 / #25 / #28 / #29 / #31 / #32 / #33 / #35 / #40 / #43 / #51）。
- 添加账号改为系统默认浏览器登录，移除内嵌 login WebView。
- 品牌改为 Z·SWITCH Community，README 双语重写，注明上游停更与社区维护。
- 清理三处低严重度复检项（重复 i18n 键、双 `get_state`、login 死代码）。
