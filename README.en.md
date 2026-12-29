# Z·SWITCH Community (zcode-switch-community)

[简体中文](README.md) ｜ **English**

> **Community-maintained fork**: this repository is a community-maintained fork of the upstream [pjpv/zcode-switch](https://github.com/pjpv/zcode-switch). Upstream `main` has had no new commits since 2026-09-25, and 12 pull requests went unmerged for a long time; this fork has merged all 12 pending PRs and continues maintenance here. The original project was maintained by pjpv; this fork keeps the upstream MIT license and copyright notice, see [LICENSE](./LICENSE).

A Tauri 2 desktop tool for one-click switching between multiple ZCode accounts, with live quota display and claim-success notifications. Only the login identity changes — projects, sessions, settings and plugins all stay untouched.

![screenshot](docs/screenshot.png)

## Download

Installers and their SHA-256 checksums are published on [GitHub Releases](https://github.com/7Dt3V5TmzAtfur/zcode-switch-community/releases):

- **Windows**: `*_x64-setup.exe` installer (recommended) / `*_portable.exe` portable build
- **macOS**: `*_aarch64.dmg` (Apple silicon) / `*_x64.dmg` (Intel)
- **Linux**: `*.deb` / `*.AppImage`

The installers are unsigned: on Windows choose "More info → Run anyway" in SmartScreen; on macOS open them via right-click.

## Features

- **Windows keepalive (opt-in)**: recover newly detected CAPTCHA interruptions by restarting the same account and resuming captured conversations, with bounded retry frequency and execution-progress checks. [Behavior and compatibility](docs/keepalive.md#english)

- **Save / switch accounts**: one-click login switching; the current login is auto-preserved before any switch — accounts are never lost; ZCode's native device identity and monitoring session are preserved, and the remote-control relay key survives switches
- **Add accounts (sign in with the system default browser)**: complete OAuth for a new account in your system default browser (BigModel / z.ai entries), or copy the authorization link to another browser; the current login is never touched
- **Quota display**: inline plan quota and reset time per account row, multi-plan grouping
- **Claim promotions**: one-click claim for eligible promotions; "Auto claim" (off by default) checks and claims periodically — manual actions take priority. A weekly schedule (e.g. Friday 21:00) can grab ZCODE WEEKEND BUILD automatically, retrying for 10 minutes after the slot
- **Claim-success notifications**: configure DingTalk, WeChat PushPlus, or an official QQ bot in Settings; receive immediate or per-round success summaries with credentials kept in the OS credential store. [Notification setup](docs/notifications.en.md)
- **Local aggregate gateway**: schedules a multi-account quota pool and exposes an Anthropic / OpenAI dual-protocol reverse proxy (`/v1/messages`, `/v1/chat/completions`, `/v1/models`); enable it and set the port/key in Settings
- **Encrypted import / export + zcode2api plaintext export**: `.zsb` bundle with PBKDF2(100k) + AES-256-GCM password encryption; optionally export a zcode2api-compatible plaintext `.json` after a danger confirmation (written directly by the backend; it contains credentials usable as-is — keep it safe and delete it promptly)
- **Bilingual UI (中文 / English)**: one-click switch in Settings — main window, tray, error messages and CLI output all covered; first run follows your OS language
- **In-app updates**: the main window notices a new version; download and install from Settings
- **Tray / autostart / CLI automation**
- **Data recovery**: automatic and manual account-library backups, retention and restore
- **Health center**: warnings for corrupted account files, backup status, login state and ZCode process state

## Merged upstream PRs

All 12 upstream PRs that had been unmerged for a long time are now merged here. Titles are kept as submitted upstream:

| PR | Title | Author |
| --- | --- | --- |
| #20 | feat(auth): 添加 z.ai 邮箱登录支持与登录接力机制 | wjsqqj |
| #25 | feat(update): 应用内检查并安装更新 | Yuuqq |
| #28 | fix: 并发刷新额度与资格，并支持领取验证失败恢复 (draft) | iiijiashu |
| #29 | feat: Windows 验证码中断保活与原会话自动恢复 (draft) | iiijiashu |
| #31 | fix: preserve native login identity and resume automatic renewal | iiijiashu |
| #32 | fix bug | ShakaRover |
| #33 | fix: 完善 Intel Mac 构建、DMG 打包及客户端适配 | nbh847 |
| #35 | fix: 修复 macOS 客户端无法获取活动套餐及 Issue #30 额度重复显示问题 | OceanNg529 |
| #40 | feat(auth): 添加账号改为复制链接 / 系统浏览器登录（替代内嵌登录窗口） | Tericerice |
| #43 | fix(quota): resilient activity detection - curl-first HTTP layer, anonymous preview fallback, version auto-probe | iiijiashu |
| #51 | feat(gateway): 本地聚合网关——多账号额度池统一调度 + Anthropic/OpenAI 双协议反代 | emoeem |
| #7 | feat(ui): v1.6.0 界面全面重构——黑白灰设计系统 | DohhhDo |

## Security Design

- **Local first**: all data stays on your machine; no telemetry, no remote storage; quota queries go directly to official endpoints
- **WebView CSP**: the `script-src` baseline is `'self'`; minimal third-party script/image sources are allowed for the official promotion web component. UI events do not rely on dynamic execution — they go through a whitelist-based dispatcher
- **No account loss**: the current login is auto-preserved before switching if not yet saved; file writes go through a temp file + atomic rename
- **Path traversal protection**: account id whitelist (`[A-Za-z0-9-]`); delete/read cannot escape the account store directory
- **Encrypted export**: PBKDF2-HMAC-SHA256 (100k iterations) + AES-256-GCM, random salt/nonce; wrong password simply fails, no plaintext traces
- **Credentials decrypted locally only**: decryption is used solely to display username/email and to generate a zcode2api plaintext export after your explicit confirmation; plaintext exports are written directly by the backend to the chosen file, never returned to the UI or logged — delete them after import
- **Update verification**: in-app updates download only from this repository's GitHub Releases ([7Dt3V5TmzAtfur/zcode-switch-community](https://github.com/7Dt3V5TmzAtfur/zcode-switch-community)) and check the published SHA-256 before installing or opening the package

## CLI

```
zcode-switch.exe --cli state|list
zcode-switch.exe --cli quota [--id <account-id>]
zcode-switch.exe --cli claim-preview [--id <account-id>]
zcode-switch.exe --cli claim-refresh --id <account-id>   # shares the UI eligibility-refresh flow; returns the activation result and claimable plans
zcode-switch.exe --cli capture [--name <name>]
zcode-switch.exe --cli switch --id <id> [--force] [--restart|--no-restart] [--hot <bool>|--no-hot]
zcode-switch.exe --cli kill
zcode-switch.exe --cli export --id <id> --out <a.zsb>
zcode-switch.exe --cli export-all --out <all.zsb>
zcode-switch.exe --cli export-zcode2api --id <id> --out <account.zcode2api.json>   # zcode2api plaintext file, no password
zcode-switch.exe --cli export-all-zcode2api --out <accounts.zcode2api.json>        # zcode2api plaintext file, no password
zcode-switch.exe --cli import --file <file.zsb>
zcode-switch.exe --cli rename|delete|update|behavior|setpath|launch
zcode-switch.exe --cli gateway [--on|--off] [--port N] [--key K]
zcode-switch.exe --cli backup
zcode-switch.exe --cli backups
zcode-switch.exe --cli restore --name <backup-name>
zcode-switch.exe --cli health
zcode-switch.exe --cli --lang en state              # English output (--lang takes a space-separated value, works anywhere in the command line; defaults to the GUI/system language)
```

CLI password (export / import): prefer the `ZSW_PASSWORD` environment variable (keeps it out of process lists and command history); `--password <password>` also works. `export-zcode2api` / `export-all-zcode2api` write a zcode2api plaintext `.json` and require no password; the file contains credentials that can sign in or be used directly — keep it safe and delete it promptly.

## FAQ

### Slow refreshes or a failed verification configuration request?

Quota, plan preview and eligibility refreshes share a limit of 3 concurrent requests. Manual actions take priority over background quota refreshes. Failed accounts retain error details and can be retried individually. Bulk eligibility refresh retains its 60-second cooldown; individual retries are independent of that cooldown.

Successful CAPTCHA configuration is cached in memory for 5 minutes, with at most one retry for a transport failure. A failed setup offers Retry in the manual verification window; batch claims retain the failed account and continue with the others. Claim submissions are not automatically replayed, and interactive verification still requires the user.

### macOS asks for Microphone / Accessibility / Screen Recording permission?

Deny all of them — nothing breaks.
The embedded pages (such as the login page) are rendered by the system WebView, which relays their requests as system permission prompts attributed to the app; neither the app itself nor its embedded pages use any of these three capabilities.

## Build

Install Node.js and the Rust toolchain (`cargo` and `rustc`) first. macOS also needs Xcode Command Line Tools (`xcode-select --install`). If Cargo is missing, follow the [official Rust installation guide](https://rust-lang.org/tools/install/), run `source "$HOME/.cargo/env"`, and check `cargo --version`.

```bash
git clone https://github.com/7Dt3V5TmzAtfur/zcode-switch-community.git
cd zcode-switch-community
npm install
npm run tauri dev      # development (HMR)
npm run dev            # frontend-only preview (open preview.html / preview-settings.html in a browser, mocked data, no Tauri needed)
npm run tauri build    # macOS: APP + DMG; Windows: NSIS
npm run dist           # copy installers into release/
cd src-tauri && cargo test   # unit tests (incl. node↔Rust cross-language crypto vectors)
```

macOS artifacts are under `src-tauri/target/release/bundle/macos/` and `src-tauri/target/release/bundle/dmg/`. Intel Macs build the x64 variant, Apple silicon Macs build ARM64. Install ZCode before use; the app detects standard Applications locations, and settings accept either a `.app` path or its internal executable.

The project CLI detects Cargo in the user directory. Mac packaging skips Finder window customization to avoid depending on Finder automation permissions.

## Community & Feedback

- Repository: [7Dt3V5TmzAtfur/zcode-switch-community](https://github.com/7Dt3V5TmzAtfur/zcode-switch-community)
- Issues: [GitHub Issues](https://github.com/7Dt3V5TmzAtfur/zcode-switch-community/issues)
- Versions & installers: [GitHub Releases](https://github.com/7Dt3V5TmzAtfur/zcode-switch-community/releases)

## License

[MIT](./LICENSE)
