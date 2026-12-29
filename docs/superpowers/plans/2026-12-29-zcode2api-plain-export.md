# zcode2api 明文账号导出实现计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在保留现有加密 `.zsb` 导出的同时，提供可导入 zcode2api 的明文 `zcode2api-accounts` v1 导出（单账号、全部、CLI），并在写入前完成整批校验与危险确认。

**Architecture:** 新增独立 Rust 模块负责凭据解密、provider/family 映射、zcode2api 限制校验、JSON 生成与私有原子写；Tauri 命令和 CLI 都只调用该模块，前端只选路径、确认风险并接收不含凭据的结果摘要。转换或校验任一项失败时整批失败且不触碰目标文件。

**Tech Stack:** Tauri 2；Rust 2021；serde/serde_json；chrono；aes-gcm/base64（仅测试构造 enc:v1）；原生 JavaScript；Node.js 测试。

**Spec:** [zcode2api 明文账号导出设计](../specs/2026-12-29-zcode2api-plain-export-design.md)；格式规范 `D:\zcode2api-import-kit\SPEC.md` 与 `template.json`。

## Global Constraints

- 输出文件是 `{"format":"zcode2api-accounts","version":1,"exported_at":"<RFC3339 UTC>","accounts":[...]}`，不写 HTTP 导入信封。
- 每个条目：`label`（≤200 Unicode 字符，截断）、`family`（`zai` 或 `bigmodel`）、`device_mid`（无效/缺失写空字符串）、`tokens`（1–32 键，key ≤100，value ≤128 KiB，不得含 `\r`/`\n`/`\0`，不得以 `enc:` 开头）；省略 `customer_id`。
- 必须导出 `tokens.zcode_jwt`（三段 JWT，身份取 `user_id`/`sub`/`id`）；`zcodejwttoken` 可为明文或 `enc:v1`（按当前数据根用户密钥解密），`enc:v2` 或解密失败整批失败，错误包含账号名。
- provider 由 `oauth:active_provider`（解密后）决定：`zai`、`bigmodel`、`zai_cn`；缺失时只在凭据键唯一指向一个 provider 时推断，否则失败。
- `zai`：family `zai`；`active_provider="zai"`；`oauth_access` 来自 `oauth:zai:access_token`；`provider_access_token` 同值、`provider_access_kind="oauth"`；可选 `provider_user_info`、`refresh_token`、`session_revision`。
- `bigmodel`：family `bigmodel`；`active_provider="bigmodel"`；`business_token` 来自 `oauth:bigmodel:access_token` 或旧 `auth_token`；`provider_access_token` 同值、`provider_access_kind="business"`；`business_customer_id` 取资料 `customerNumber` 或 JWT payload `customer_id`（都没有则省略）；可选 `provider_user_info`、`refresh_token`。
- `zai_cn`：family `bigmodel`；`active_provider="zai_cn"`；解析 `oauth:linked_bigmodel`，要求 `userId` 等于 JWT 身份，`customerId` → `business_customer_id`、`accessToken` → `business_token`，规范化 `linked_bigmodel` JSON 字符串；保留对应 provider 的 `provider_access_token` 和 `provider_access_kind="oauth"`。
- `provider_user_info` 只保留 zcode2api 白名单字段（`user_id,id,name,username,displayName,email,customerNumber,customerName,nickName` 非空字符串）；若含非空 `user_id` 必须与 JWT 身份一致。
- 单批 1–10000 个账号，输出 JSON 字节数 ≤30 MiB；空账号库报错。
- 明文内容只由 Rust 后端直接写入用户选择路径，不返回前端、不写日志；写入采用临时文件 + 原子 rename，Unix 下临时文件/目标权限为 0600。
- 导出前必须显示危险确认：说明文件包含可直接登录/使用的明文凭据，请妥善保管并及时删除；不显示密码输入弹窗。
- 现有加密导出、导入、通知功能不变；不触碰未跟踪的 `yarn.lock`、`.openidea/.gitignore`。
- 本次功能与 `5b3d3d1` 通知修复分开提交；`v1.7.6` 版本号、Changelog、发布提交另做，不混入功能提交。

## Review Focus

1. 批量中后续账号转换失败时，先前账号的明文不得落盘；目标路径若已存在文件必须保持原样且不残留临时文件。（任务 1）
2. `enc:v2`、无法解密的 `enc:v1`、解密后仍以 `enc:` 开头、含控制字符或超过单 token 128 KiB 的凭据都必须整批失败，错误含账号名但不含任何凭据值。（任务 1）
3. `zai_cn` 的 linked userId、`provider_user_info.user_id` 与 JWT 身份不一致，或 provider 键存在多个可推断来源时必须失败，不能静默挑选。（任务 1）
4. 前端确认前不得调用 finalize，取消路径不得创建文件或发密码请求；前端状态与 toast 不得包含 token；CLI 不要求密码且错误时不覆盖已有目标文件。（任务 2、3、4）
5. 超长名称/设备号/批量数量/输出大小边界都需按 zcode2api 约束处理：名称截断、无效设备号清空、超批量/超文件大小失败。（任务 1）

---

### Task 1：实现 zcode2api 转换器与私有原子写

**Files:**
- Create: `src-tauri/src/zcode2api.rs`
- Modify: `src-tauri/src/lib.rs`（`mod zcode2api;`）
- Modify: `src-tauri/src/i18n.rs`（新增中英文 `err.z2a.*` 与 `dialog.zcode2api_json`）
- Test: `src-tauri/src/zcode2api.rs` 内 `#[cfg(test)] mod tests`

**Interfaces:**
- `pub fn export_json(accounts: &[Account], home: &Path) -> Result<String, String>`：校验数量，生成缩进 JSON 并追加换行，检查 30 MiB 上限。
- `pub fn export_to_path(path: &Path, accounts: &[Account], home: &Path) -> Result<(), String>`：先完整生成/校验 JSON，再用私有原子写落盘。
- 内部 `build_export_at(accounts, home, exported_at: &str) -> Result<TransferFile, String>`；`export_entry(account, secret) -> Result<TransferEntry, String>`；错误通过 `err.z2a.account` 包装账号名。
- 内部 `read_cred(creds, key, home) -> Result<Option<String>, CredReadError>`：区分缺失/空值、非字符串、`enc:v2`/未知加密、`enc:v1` 解密失败、合法明文。
- 内部 `validate_token_value(key, value) -> Result<(), String>` 与 `validate_token_map(&tokens)`。
- 常量：`FORMAT = "zcode2api-accounts"`、`VERSION = 1`、`MAX_ACCOUNTS = 10_000`、`MAX_EXPORT_BYTES = 30 * 1024 * 1024`、`MAX_TOKEN_BYTES = 128 * 1024`。

- [ ] **Step 1：写转换与失败路径测试**

测试辅助：`jwt(payload)` 用 URL-safe 无填充 base64 构造三段 JWT；`encrypt_v1(plain, home)` 用 `zcrypto::default_secret(home)` 派生 SHA-256 密钥与 Aes256Gcm 构造 `enc:v1:<nonce>.<tag>.<ct>`；`assert_zcode2api_valid(entry)` 按导入规范断言 family/provider、token 数量/长度/控制字符/`enc:`、JWT 身份、profile/linked 一致性。

- `zai_maps_oauth_access_profile_and_metadata`：zai 凭据输出 `family=zai`、`active_provider=zai`、`oauth_access` 与 `provider_access_token` 同值、`provider_access_kind=oauth`、白名单 profile 去掉 avatar、保留 refresh/session_revision；`assert_zcode2api_valid` 通过。
- `bigmodel_maps_business_token_and_customer_id`：`business_token`/`provider_access_token` 同值、kind `business`、`business_customer_id` 优先取资料 `customerNumber`；无 customer_id 字段。
- `legacy_bigmodel_auth_token_and_provider_inference_work`：仅 `auth_token` + `refresh_token` + JWT（payload 含 `customer_id`）可唯一推断 `bigmodel`，输出 legacy token 与 JWT customer_id。
- `zai_cn_normalizes_linked_bigmodel_and_business_fields`：输出 family `bigmodel`、provider `zai_cn`、linked JSON 仅保留 `userId`/`customerId`/`accessToken`、business 字段来自 linked、provider_access 字段来自 `oauth:zai_cn:access_token`。
- `encrypted_v1_credentials_are_decrypted_before_export`：jwt、active_provider、access_token、profile、linked 使用 `enc:v1:` 加密时仍正确导出。
- `encrypted_v2_or_undecryptable_credentials_fail_with_account_name`：任一必需字段为 `enc:v2:...` 或坏 `enc:v1:` 时 Err 含账号名、对应 key、不含原始/解密值。
- `missing_or_ambiguous_provider_and_missing_tokens_fail`：无 JWT、仅两段 JWT、provider 缺失且同时存在 `oauth:zai`/`oauth:bigmodel` token、zai 缺 access、bigmodel 缺 business token、zai_cn 缺 `oauth:linked_bigmodel` 均失败并含账号名。
- `linked_profile_identity_mismatch_fails`：linked `userId` 与 JWT 身份不同、profile `user_id` 不同均失败。
- `token_and_device_field_limits_are_enforced`：value 含 `\n`/`\0`、以 `enc:` 开头、长度 `128 KiB + 1` 均失败；label 截断为 200 字符；`device_mid` 含控制字符或 >512 字节时输出空字符串。
- `export_envelope_is_transfer_v1_and_omits_customer_id`：`format=zcode2api-accounts`、`version=1`、`exported_at` 可被 RFC3339 解析且 UTC `Z` 结尾；条目无 `customer_id`；`serde_json::to_string` 以 `{"format":` 开头。
- `batch_failure_leaves_existing_target_untouched`：目标已有 `old`，传入有效 + 无效账号 → Err 含无效账号名，文件仍为 `old`，目录无 `tmp-*` 残留。
- `export_to_path_overwrites_existing_target`：有效导出覆盖已有 `old` 文件并只留下目标文件。
- `too_many_accounts_and_oversized_output_are_rejected`：10001 个账号报批量上限（在转换前）；`check_export_size(MAX_EXPORT_BYTES + 1)` 报 30 MiB 上限。
- `atomic_export_sets_private_permissions_on_unix`（仅 `#[cfg(unix)]`）：写入后 mode & 0o077 == 0。

- [ ] **Step 2：运行测试确认失败**

Run: `cargo test --manifest-path src-tauri/Cargo.toml --lib zcode2api`
Expected: FAIL（模块/类型/函数不存在）。

- [ ] **Step 3：实现转换器与私有原子写**

实现要点：
- JSON 字段顺序固定 `format,version,exported_at,accounts`；条目顺序 `label,family,[customer_id],device_mid,tokens`，`customer_id` 永不输出；tokens 用 `BTreeMap` 或固定字段顺序均可，保证为 JSON object。
- `exported_at = chrono::Utc::now().to_rfc3339_opts(SecondsFormat::Secs, true)`；测试可调用 `build_export_at` 固定时间。
- `provider_user_info` 解析为对象后检查 `user_id`（按 zcode2api `Truth`/`Str` 语义），过滤白名单非空字符串并以紧凑 JSON 字符串输出；过滤后为空则省略。
- `linked_bigmodel` 接受 `customerId`/`customer_id`、`accessToken`/`access_token`，要求 `userId`（或 `user_id`）等于 JWT 身份；规范化为紧凑 JSON 字符串。
- `raw_token` 字符串校验：`len(value.as_bytes()) <= MAX_TOKEN_BYTES`、不含 `\r`/`\n`/`\0`、不以 `enc:` 开头；必填 token 非空（trim 后判断空）。
- `active_provider` 解密后 `trim`；推断时只统计存在且非空的 `oauth:zai:access_token`、`oauth:bigmodel:access_token`/`auth_token`、`oauth:zai_cn:access_token`，去重后必须恰好一个；无法解密任一候选键直接失败。
- `export_json` 先检查 `1..=MAX_ACCOUNTS`；序列化后检查 `body.len() > MAX_EXPORT_BYTES` 并返回 `err.z2a.too_large`。
- 私有原子写：父目录为空则当前目录，否则 `create_dir_all`；同目录 `tmp-<uuid>` 用 `OpenOptions::create_new(true)` 写入；Unix 加 `OpenOptionsExt::mode(0o600)`；写入或 rename 失败移除临时文件并用现有 `err.write_file`/`err.rename_fail` 格式报错。
- `lib.rs` 增加 `mod zcode2api;`。
- `i18n.rs` 中英文各加：`err.z2a.too_many`、`err.z2a.too_large`、`err.z2a.account`（`{name}`/`{reason}`）、`err.z2a.no_jwt`、`err.z2a.bad_jwt`、`err.z2a.bad_provider`、`err.z2a.no_provider`、`err.z2a.decrypt`（`{key}`）、`err.z2a.bad_type`（`{key}`）、`err.z2a.bad_value`（`{key}`）、`err.z2a.too_long`（`{key}`）、`err.z2a.control`（`{key}`）、`err.z2a.no_oauth`、`err.z2a.no_business`、`err.z2a.no_linked`、`err.z2a.bad_linked`、`err.z2a.bad_profile`、`dialog.zcode2api_json`。

- [ ] **Step 4：运行 Task 1 测试**

Run: `cargo test --manifest-path src-tauri/Cargo.toml --lib zcode2api`
Expected: PASS（所有转换/失败/原子写测试通过）。

### Task 2：注册 Tauri 明文导出命令

**Files:**
- Modify: `src-tauri/src/lib.rs`（命令与 `generate_handler!`）
- Test: 由 Task 3 前端测试断言命令名与参数

**Interfaces:**
- `export_zcode2api_pick_path(app: AppHandle, id: String) -> Result<Value, String>`：加载账号，保存对话框过滤器 `dialog.zcode2api_json`、`["json"]`，默认文件名 `"{sanitize_filename(name)}.zcode2api.json"`；返回 `{"picked":false}` 或 `{"picked":true,"path":...,"name":...}`。
- `export_zcode2api_finalize(path: String, id: String) -> Result<Value, String>`：加载账号并调用 `zcode2api::export_to_path`；返回 `{"saved":true,"path":path,"count":1}`；不返回明文，不写日志。
- `export_all_zcode2api_pick_path(app: AppHandle) -> Result<Value, String>`：账号库空返回 `err.export.empty`；默认文件名 `zcode-accounts.zcode2api.json`；返回 `picked/path/count`。
- `export_all_zcode2api_finalize(path: String) -> Result<Value, String>`：账号库空返回 `err.export.empty_short`；调用 `zcode2api::export_to_path`；返回 `saved/path/count`。
- 四个命令注册到 `tauri::generate_handler!`，不改动现有 `export_*` 加密命令。

- [ ] **Step 1：实现四个命令并注册**
- [ ] **Step 2：编译验证**

Run: `cargo check --manifest-path src-tauri/Cargo.toml --lib`
Expected: PASS；新增命令无编译错误。

### Task 3：前端批量/单账号明文导出与危险确认

**Files:**
- Modify: `src/main.js`（`actions.exportOnePlain`、账号菜单项）
- Modify: `src/settings.js`（`actions.exportAllPlain`、导入 `openConfirmModal`、账号库按钮）
- Modify: `src/locales/zh.js`、`src/locales/en.js`、`src/styles.css`（账号库按钮行允许换行）
- Test: Create `tests/zcode2api-export.test.mjs`

**Interfaces:**
- `main.js`：`actions.exportOnePlain(id)` 先 `invoke("export_zcode2api_pick_path",{id})`；取消则 toast `m.exportCanceled`；否则 `openConfirmModal({kind:"danger",icon:"alert",title:t("z2a.confirmTitleOne",{name:p.name}),desc:t("z2a.confirmDesc",{path:esc(p.path)}),yesLabel:t("z2a.confirmYes"),onYes})`。`onYes` 内 `invoke("export_zcode2api_finalize",{path:p.path,id})`，成功后 toast `z2a.exportedToast` + `z2a.exportedToastDetail`，失败 catch 后 toast `stripErr(e)` 为 `err`；不调用 `openPwModal`。
- 账号菜单在 `acct.menu.export` 后增加 `acct.menu.exportPlain`，点击 `actions.exportOnePlain(id)`。
- `settings.js`：`actions.exportAllPlain()` 先 `invoke("export_all_zcode2api_pick_path")`；取消 toast `m.exportCanceled`；否则危险确认标题 `z2a.confirmTitleAll`（`count`）、同 desc/yesLabel；`onYes` 调 `invoke("export_all_zcode2api_finalize",{path:p.path})`，成功 toast `z2a.exportedAllToast`（`count`）detail `r.path`；失败 toast 错误。
- 设置页账号库 `.lib-row` 增加按钮 `click="actions.exportAllPlain()"`，文案 `s.exportAllPlainBtn`，账号库为空时 disabled。
- 新 locale keys（zh/en 对齐）：`acct.menu.exportPlain`、`s.exportAllPlainBtn`、`z2a.confirmTitleOne`（`{name}`）、`z2a.confirmTitleAll`（`{count}`）、`z2a.confirmDesc`（`{path}`，必须明确写出文件包含可直接登录/使用的明文凭据、妥善保管、及时删除）、`z2a.confirmYes`、`z2a.exportedToast`（`{path}`）、`z2a.exportedToastDetail`、`z2a.exportedAllToast`（`{count}`）。

- [ ] **Step 1：写前端测试**
  - `menu_keeps_encrypted_and_adds_plain_export`：用 `harness("main.js")` 注入 `openMenu` spy、`openConfirmModal` spy，捕获账号菜单项，断言同时有 `acct.menu.export` 与 `acct.menu.exportPlain`。
  - `single_plain_export_confirms_danger_then_finalizes_without_password_modal`：invoke `export_zcode2api_pick_path` 返回 `{picked:true,path:"/tmp/a.json",name:"Acct"}`；调用 `actions.exportOnePlain("acct-1")` 后断言 confirm 收到 `kind:"danger"`、标题/描述含 path，`export_zcode2api_finalize` 尚未调用且 `openPwModal` 未调用；执行 `await yes()` 后断言 finalize 参数 `{path:"/tmp/a.json",id:"acct-1"}`，成功 toast，且全程无 `export_finalize`/`export_pick_path`。
  - `single_plain_export_cancel_does_not_confirm_or_finalize`：pick 返回 `{picked:false}`；断言只 toast 取消，无 confirm、无 finalize。
  - `settings_all_plain_export_confirms_then_finalizes`：渲染设置页断言按钮 `actions.exportAllPlain()` 存在且非禁用；调用后 pick 返回 `{picked:true,path:"/tmp/all.json",count:2}`；断言危险确认，yes 后 `export_all_zcode2api_finalize` 参数 `{path}`，toast 成功，无密码弹窗/加密导出调用。
  - `settings_all_plain_export_cancel_does_not_confirm_or_finalize`。
  - `plain_export_copy_warns_about_plaintext_credentials`：导入 zh/en locale 字典，断言 `z2a.confirmDesc` 同时含 zcode2api/明文/凭据/删除语义且两种语言都有 `{path}`，`acct.menu.exportPlain` 与 `s.exportAllPlainBtn` 标明 zcode2api。
- [ ] **Step 2：运行测试确认失败**

Run: `node --test tests/zcode2api-export.test.mjs`
Expected: FAIL（功能与文案不存在）。

- [ ] **Step 3：实现 UI、按钮与文案**
- [ ] **Step 4：运行前端测试与 i18n 检查**

Run: `node --test tests/zcode2api-export.test.mjs && npm run check:i18n`
Expected: PASS；i18n zh/en 键一致且无未定义 key。

### Task 4：CLI 子命令与文档

**Files:**
- Modify: `src-tauri/src/cli.rs`
- Modify: `src-tauri/src/i18n.rs`（`cli.missing_cmd` 列表、`cli.usage.export_zcode2api`、`cli.usage.export_all_zcode2api`）
- Modify: `README.md`、`README.en.md`
- Test: `src-tauri/src/cli.rs` 内 `#[cfg(test)] mod tests`

**Interfaces:**
- `cli::run` 新增分支：
  - `"export-zcode2api"` → 调内部 `zcode2api_export(&paths, rest)`
  - `"export-all-zcode2api"` → 调内部 `zcode2api_export_all(&paths, rest)`
- `fn zcode2api_export(paths: &Paths, rest: &[String]) -> (String, i32)`：要求 `--id` 与 `--out`，缺失返回 usage 错误码 2；`load_account(paths,id)`；`export_to_path(Path::new(out), &[acc], &paths.home)`；成功 `ok(json!({"out": out, "encrypted": false, "count": 1}))`，失败 `err(e)` 码 1。**不读取密码**。
- `fn zcode2api_export_all(paths: &Paths, rest: &[String]) -> (String, i32)`：要求 `--out`；空账号库返回 `err.export.empty_short` 码 1；`list_accounts` 后 `export_to_path`；成功 `ok(json!({"out": out, "encrypted": false, "count": n}))`；失败 `err(e)` 码 1。
- `cli.missing_cmd` 与 README CLI 列表加入两个子命令；用法文案标明明文风险与无需密码。

- [ ] **Step 1：写 CLI 测试**
  - `cli_export_zcode2api_single_writes_transfer_file_without_password`：临时 `Paths` + `save_account` 一个 zai 账号；调用 `zcode2api_export(&paths, &args)`；解析输出 `ok=true`、`encrypted=false`、`count=1`、`out`；读取目标 JSON 断言 format/version/accounts[0].tokens；断言输出 JSON 不含 access token 值。
  - `cli_export_all_zcode2api_writes_all_accounts`：保存两个有效账号；调用 helper；断言 `count=2`、文件 accounts 长度 2。
  - `cli_zcode2api_export_requires_id_and_out`：缺参数返回退出码 2、`ok=false`、错误文案含命令名。
  - `cli_zcode2api_failed_batch_leaves_target_unchanged`：一个有效 + 一个无效（缺 JWT）；目标文件预写 `sentinel`；调用全部导出返回码 1、`ok=false`、error 含无效账号名；文件仍为 `sentinel`。
- [ ] **Step 2：运行测试确认失败**

Run: `cargo test --manifest-path src-tauri/Cargo.toml --lib cli::tests`
Expected: FAIL（两个子命令/helper 不存在）。

- [ ] **Step 3：实现 CLI 分支、文案和文档**
  - README CLI 示例增加：
    `zcode-switch.exe --cli export-zcode2api --id <id> --out <account.zcode2api.json>`
    `zcode-switch.exe --cli export-all-zcode2api --out <accounts.zcode2api.json>`
    并注明明文文件包含可直接使用的凭据，请妥善保管并及时删除；此命令不需要密码。英文 README 同步。
  - 不改现有 `export`/`export-all` 的密码行为。

- [ ] **Step 4：运行 CLI 测试**

Run: `cargo test --manifest-path src-tauri/Cargo.toml --lib cli::tests`
Expected: PASS。

### Task 5：全量验证与功能提交

**Files:** 上述全部变更 + 本计划与设计文档。

- [ ] **Step 1：运行完整验证**

Run:
```bash
export RUSTUP_HOME='/d/dev_tools/rust/rustup' CARGO_HOME='/d/dev_tools/rust/cargo'
export PATH='/c/Windows/System32/WindowsPowerShell/v1.0:/d/dev_tools/mingw64/bin:/d/dev_tools/rust/cargo/bin:/d/dev_tools/rust/rustup/toolchains/stable-x86_64-pc-windows-gnu/bin:/c/Windows/System32:/d/Git/bin'
"/d/dev_tools/rust/cargo/bin/cargo.exe" test --manifest-path src-tauri/Cargo.toml --lib
npm test
npm run check:i18n
npm run test:console
npm run build
```
Expected: Rust 全部通过（含新增）；`npm test` 全部通过；i18n、console、build 通过。若系统环境限制某检查，明确说明未验证项和应运行命令。

- [ ] **Step 2：检查 diff 与安全清单**
  - `git diff --stat`、`git diff` 确认没有密钥/真实 token、没有把明文写入日志或前端状态、没有修改未跟踪文件。
  - 确认现有加密导出/导入/通知测试仍通过。
- [ ] **Step 3：独立提交明文导出功能**

```bash
git add src-tauri/src/zcode2api.rs src-tauri/src/lib.rs src-tauri/src/cli.rs src-tauri/src/i18n.rs src/main.js src/settings.js src/styles.css src/locales/zh.js src/locales/en.js tests/zcode2api-export.test.mjs README.md README.en.md docs/superpowers/specs/2026-12-29-zcode2api-plain-export-design.md docs/superpowers/plans/2026-12-29-zcode2api-plain-export.md
git commit -m "feat: 支持导出 zcode2api 明文账号文件"
```
提交信息按仓库既有惯例可附 `Co-Authored-By: BaoCode <noreply@baocode.dev>`；不得包含 `yarn.lock`、`.openidea/.gitignore`。版本号与 v1.7.6 收尾不在本次提交内。
