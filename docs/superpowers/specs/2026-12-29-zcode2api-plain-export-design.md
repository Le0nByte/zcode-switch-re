# zcode2api 明文账号导出设计

## 目标

在保留现有加密 `.zsb` 导出的基础上，新增可直接导入 zcode2api 的明文账号文件导出。参考 `D:\zcode2api-import-kit\SPEC.md` 与 `template.json`，输出 `zcode2api-accounts` v1 文件。

## 范围

- 单账号导出：账号菜单新增「导出账号（zcode2api 明文）」。
- 全部导出：设置 → 账号库新增「导出全部（zcode2api 明文）」。
- CLI 同步支持：`export-zcode2api --id <id> --out <file.json>`、`export-all-zcode2api --out <file.json>`。
- 现有加密导出与导入保持不变。

## 格式映射

输出 `{"format":"zcode2api-accounts","version":1,"exported_at":"<RFC3339 UTC>","accounts":[...]}`，不写 HTTP 导入信封；文件本身可作为导入接口的 `data` 字段。

每个账号输出一个 `TransferEntry`：

- 从账号 `credentials` 读取并解密（`enc:v1` 使用当前数据根用户密钥；`enc:v2` 或无法解密视为失败）：
  - `zcodejwttoken` → `tokens.zcode_jwt`；必须为包含 `user_id`/`sub`/`id` 的三段 JWT。
  - `oauth:active_provider` 决定 provider：`zai` / `bigmodel` / `zai_cn`；缺失时仅在可从凭据键唯一判断时推断，否则失败。
- `zai`：`family="zai"`；`active_provider="zai"`；`oauth_access` 取 `oauth:zai:access_token`；同时写入同等值的 `provider_access_token`、`provider_access_kind="oauth"`；可选 `provider_user_info`、`refresh_token`、`session_revision`。
- `bigmodel`：`family="bigmodel"`；`active_provider="bigmodel"`；`business_token` 取 `oauth:bigmodel:access_token` 或旧字段 `auth_token`；`provider_access_token` 同值、`provider_access_kind="business"`；`business_customer_id` 取用户资料 `customerNumber` 或 JWT payload `customer_id`；可选 `provider_user_info`、`refresh_token`。
- `zai_cn`：`family="bigmodel"`；`active_provider="zai_cn"`；将 `oauth:linked_bigmodel` 解析并规范化为 JSON 字符串；要求 `userId` 与 JWT 身份一致，取 `customerId` → `business_customer_id`、`accessToken` → `business_token`；同时保留 `provider_access_token`/`provider_access_kind="oauth"`。
- `provider_user_info` 输出规范化的 JSON 字符串；若其中 `user_id` 与 JWT 身份不一致则失败。
- `label` 使用账号显示名（截断到 200 字符）；`device_mid` 使用账号的 `virtual_device_mid`，无效或缺失时写空字符串；`customer_id` 不写，由 zcode2api 依据 JWT 自动推导。
- 任一条凭据包含 `enc:`、控制字符（`\r`/`\n`/`\0`）、缺少必需 token、或超过字段长度限制时，整批导出失败且不写半成品文件，错误中包含账号名称以便定位。

## 安全与持久化

- 明文文件只由 Rust 后端直接写入用户选择的 `.json` 路径，内容不返回前端、不写日志。
- 导出前显示危险确认提示，说明文件包含可直接登录/使用的明文凭据，请妥善保管并及时删除。
- 写文件使用现有原子写；Unix 下尽量限制为当前用户可读写。
- 校验 zcode2api 限制：1–10000 个账号、输出文件不超过 30 MiB。

## 测试策略

- Rust 单元测试覆盖三种 family 映射、明文/`enc:v1` 输入、缺失或 `enc:v2` 凭据失败、字段清洗、批量 JSON 结构，以及与 kit 约束的一致性校验。
- 前端测试覆盖导出确认、无密码导出调用、取消路径；CLI 覆盖参数与输出。
- 不与真实 zcode2api 服务交互；验证输出 JSON 结构及规则。
