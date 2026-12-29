# Z·SWITCH Community (zcode-switch-community)

**简体中文** ｜ [English](README.en.md)

> **社区维护版**：本仓库是上游 [pjpv/zcode-switch](https://github.com/pjpv/zcode-switch) 的社区维护分支。上游 `main` 自 2026-09-25 起没有新提交，12 个 PR 长期未合并；本仓库已合并全部 12 个待处理 PR，并从这里继续维护。原项目由 pjpv 维护，沿用上游的 MIT 许可与版权声明，见 [LICENSE](./LICENSE)。

Tauri 2 桌面工具：在多个 ZCode 账号之间一键切换，自动显示额度，并在领取成功后推送通知。只换登录身份——项目、会话、设置全部共用不动。

![screenshot](docs/screenshot.png)

## 下载

安装包与 SHA-256 校验和见 [GitHub Releases](https://github.com/7Dt3V5TmzAtfur/zcode-switch-community/releases)：

- **Windows**：`*_x64-setup.exe` 安装包（推荐）／`*_portable.exe` 便携版
- **macOS**：`*_aarch64.dmg`（Apple 芯片）／`*_x64.dmg`（Intel 芯片）
- **Linux**：`*.deb`／`*.AppImage`

安装包未签名：Windows SmartScreen 选「更多信息 → 仍要运行」，macOS 右键打开。

## 功能

- **Windows 保活（可选）**：检测新发生的验证码中断，同账号重启 ZCode 并恢复原会话；持续重试、执行进展确认，默认关闭。[使用说明与兼容范围](docs/keepalive.md)

- **保存 / 切换账号**：一键切换登录身份；切换前自动保全当前登录，绝不丢号；沿用 ZCode 本机设备标识和监控会话，远程控制中继密钥跨切换保活
- **添加账号使用系统默认浏览器登录**：BigModel / z.ai 双入口，也可复制授权链接到其他浏览器；全程不动当前登录
- **额度展示**：账号行内联显示套餐额度与重置时间，多套餐分组
- **活动领取**：可领套餐一键领取；「自动领取」开关（默认关）定时自动检测并领取，手动操作优先；支持每周定时（如周五 21:00）自动抢 ZCODE WEEKEND BUILD，错过时刻后 10 分钟内重试
- **领取成功通知**：可在设置中配置钉钉、微信 PushPlus、QQ 官方机器人，领取成功后发送单笔或轮次汇总；凭证保存在系统凭证库。[通知配置说明](docs/notifications.md)
- **本地聚合网关**：多账号额度池统一调度，提供 Anthropic / OpenAI 双协议反代（`/v1/messages`、`/v1/chat/completions`、`/v1/models`）；设置页配置开关、端口与访问密钥
- **加密导入导出 + zcode2api 明文导出**：`.zsb` 捆绑包使用 PBKDF2(100k) + AES-256-GCM 口令加密；另可在危险确认后导出兼容 zcode2api 的明文 `.json`（直接由后端写入，文件含可直接使用的凭据，请妥善保管并及时删除）
- **中英双语**：设置里一键切换 中文 / English，主窗、托盘、错误提示、CLI 输出全覆盖；首次运行按系统语言自动选择
- **应用内更新**：发现新版本时主窗口会提示，也可在设置里下载并安装
- **托盘 / 开机自启 / CLI 自动化**
- **数据恢复**：账号库自动备份、手动备份、备份保留与恢复
- **异常健康中心**：损坏账号文件、备份状态、登录状态和 ZCode 运行状态提示

## 已合并的上游 PR

以下 12 个长期未合并的上游 PR 已全部合并到本仓库：

| PR | 标题 | 作者 |
| --- | --- | --- |
| #20 | feat(auth): 添加 z.ai 邮箱登录支持与登录接力机制 | wjsqqj |
| #25 | feat(update): 应用内检查并安装更新 | Yuuqq |
| #28 | fix: 并发刷新额度与资格，并支持领取验证失败恢复（草稿） | iiijiashu |
| #29 | feat: Windows 验证码中断保活与原会话自动恢复（草稿） | iiijiashu |
| #31 | fix: preserve native login identity and resume automatic renewal | iiijiashu |
| #32 | fix bug | ShakaRover |
| #33 | fix: 完善 Intel Mac 构建、DMG 打包及客户端适配 | nbh847 |
| #35 | fix: 修复 macOS 客户端无法获取活动套餐及 Issue #30 额度重复显示问题 | OceanNg529 |
| #40 | feat(auth): 添加账号改为复制链接 / 系统浏览器登录（替代内嵌登录窗口） | Tericerice |
| #43 | fix(quota): resilient activity detection - curl-first HTTP layer, anonymous preview fallback, version auto-probe | iiijiashu |
| #51 | feat(gateway): 本地聚合网关——多账号额度池统一调度 + Anthropic/OpenAI 双协议反代 | emoeem |
| #7 | feat(ui): v1.6.0 界面全面重构——黑白灰设计系统 | DohhhDo |

## 安全设计

- **本地优先**：所有数据在本地，无遥测、无远端存储；额度查询直连官方接口
- **WebView CSP**：`script-src` 基线为 `'self'`；为官方活动的网页组件放行了最小范围的第三方脚本与图片来源，界面事件不依赖动态执行、走白名单式分发
- **防丢号**：切换前自动保全未入库登录；文件写入走临时文件 + 原子 rename
- **路径穿越防护**：账号 id 白名单（`[A-Za-z0-9-]`），删除/读取均不可逃出账号库目录
- **加密导出**：PBKDF2-HMAC-SHA256（100k 迭代）+ AES-256-GCM，随机 salt/nonce；错密码即失败，无明文痕迹
- **凭据只在本地解密**：凭据解密仅用于显示用户名/邮箱和生成经你明确确认的 zcode2api 明文导出；明文导出由后端直接写入所选文件，不返回界面、不写日志，导入后请及时删除
- **更新包校验**：应用内更新只下载本仓库（[7Dt3V5TmzAtfur/zcode-switch-community](https://github.com/7Dt3V5TmzAtfur/zcode-switch-community)）GitHub Releases 的安装包，核对随发布附带的 SHA-256 后才安装或打开

## CLI

```
zcode-switch.exe --cli state|list
zcode-switch.exe --cli quota [--id <账号id>]
zcode-switch.exe --cli claim-preview [--id <账号id>]
zcode-switch.exe --cli claim-refresh --id <账号id>   # 与界面的刷新资格共用同一流程，返回激活结果和可领套餐
zcode-switch.exe --cli capture [--name 名称]
zcode-switch.exe --cli switch --id <id> [--force] [--restart|--no-restart] [--hot <bool>|--no-hot]
zcode-switch.exe --cli kill
zcode-switch.exe --cli export --id <id> --out <a.zsb>
zcode-switch.exe --cli export-all --out <all.zsb>
zcode-switch.exe --cli export-zcode2api --id <id> --out <account.zcode2api.json>   # zcode2api 明文文件，无需密码
zcode-switch.exe --cli export-all-zcode2api --out <accounts.zcode2api.json>        # zcode2api 明文文件，无需密码
zcode-switch.exe --cli import --file <file.zsb>
zcode-switch.exe --cli rename|delete|update|behavior|setpath|launch
zcode-switch.exe --cli gateway [--on|--off] [--port N] [--key K]
zcode-switch.exe --cli backup
zcode-switch.exe --cli backups
zcode-switch.exe --cli restore --name <backup-name>
zcode-switch.exe --cli health
zcode-switch.exe --cli --lang en state              # 英文输出（--lang 空格传值、可置于任意位置；默认跟 GUI 语言/系统语言）
```

CLI 密码（export / import）：优先环境变量 `ZSW_PASSWORD`（不出现在进程列表和命令历史），也可 `--password <密码>`。`export-zcode2api` / `export-all-zcode2api` 输出 zcode2api 明文 `.json`，不需要密码；文件包含可直接登录/使用的凭据，请妥善保管并及时删除。

## 常见问题

### 刷新慢或领取时验证配置加载失败？

额度、套餐预览和资格刷新共用最多 3 个并行请求，手动操作优先于后台额度刷新。失败账号保留错误详情，可在账号行单独重试；批量资格刷新仍有 60 秒冷却，单账号重试不受该整轮冷却限制。

验证配置成功后在当前进程缓存 5 分钟，连接类故障最多重试一次。配置或组件加载失败时，手动验证窗口提供「重试」；批量领取会保留失败账号并继续其他账号。领取请求本身不会自动重发，人工验证仍需用户完成。

### macOS 弹出「麦克风 / 辅助功能 / 录屏」权限询问？

全部拒绝即可，不影响任何功能。
应用内嵌的登录等网页由系统 WebView 渲染，网页发起的请求会被透传为应用的系统权限询问；应用本体与其内嵌网页均未使用这三项能力。

## 构建

先安装 Node.js 和 Rust 工具链（需要 `cargo`、`rustc`）。macOS 还需要 Xcode Command Line Tools，使用 `xcode-select --install` 安装。

若出现 `cargo metadata ... No such file or directory`，说明 Cargo 未安装或不在 PATH。按 [Rust 官方安装说明](https://rust-lang.org/tools/install/) 安装后，执行 `source "$HOME/.cargo/env"`，再用 `cargo --version` 检查。

```bash
git clone https://github.com/7Dt3V5TmzAtfur/zcode-switch-community.git
cd zcode-switch-community
npm install
npm run tauri dev      # 开发（HMR）
npm run dev            # 仅前端预览（浏览器打开 preview.html / preview-settings.html，内置 mock 数据，无需 Tauri）
npm run tauri build    # macOS：APP + DMG；Windows：NSIS
npm run dist           # 将 macOS DMG 或 Windows 安装包、便携版复制到 release/
cd src-tauri && cargo test   # 单元测试（含 node↔Rust 跨语言加密向量）
```

macOS 构建产物在 `src-tauri/target/release/bundle/macos/` 和 `src-tauri/target/release/bundle/dmg/`。Intel Mac 构建 x64 版本，Apple 芯片 Mac 构建 ARM64 版本。使用前需安装 ZCode；默认探测系统或用户 Applications 目录，也可以在设置中填写 `.app` 或其内部可执行文件路径。

项目构建入口会识别用户目录下的 Cargo；Mac 打包自动跳过 Finder 窗口美化脚本，避免依赖 Finder 自动化权限。

## 社区与反馈

- 仓库：[7Dt3V5TmzAtfur/zcode-switch-community](https://github.com/7Dt3V5TmzAtfur/zcode-switch-community)
- 问题反馈：[GitHub Issues](https://github.com/7Dt3V5TmzAtfur/zcode-switch-community/issues)
- 版本与安装包：[GitHub Releases](https://github.com/7Dt3V5TmzAtfur/zcode-switch-community/releases)

## License

[MIT](./LICENSE)
