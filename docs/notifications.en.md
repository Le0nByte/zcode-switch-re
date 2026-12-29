# Claim Success Notifications

Z·SWITCH Community can send claim-success notifications to DingTalk, WeChat PushPlus, or an official QQ bot.

Configure notifications under `Settings → Notifications`. The three channels are independent and can be enabled together. All channels are disabled by default.

## Supported channels

### DingTalk group bot

Prepare:

- The complete Webhook URL of a DingTalk custom bot.
- The `SEC` signing secret when the bot uses DingTalk signing security.

Only DingTalk's official HTTPS Webhook host is accepted. Notification titles include `ZCode`; if the bot uses DingTalk custom-keyword security, add `ZCode` to its keyword list.

### WeChat PushPlus

Prepare a PushPlus user token or message token. The app sends through PushPlus's official `/send` endpoint and keeps the token in the HTTPS request body rather than the URL.

Your PushPlus account must satisfy the platform's current real-name verification and API requirements. See the [PushPlus documentation](https://www.pushplus.plus/push1.html) for the current rules.

### Official QQ bot

Prepare:

- The QQ Open Platform bot `AppID`.
- The QQ Open Platform bot `AppSecret`.
- The recipient `OpenID`.
- A recipient type: direct message or group.

A QQ `OpenID` is not a normal QQ number. Direct messages use the bot-specific `user_openid`; groups use the bot-specific `group_openid`. OpenIDs cannot be moved between bots. The recipient must allow proactive bot messages. For group delivery, the bot must already be in the group and be allowed to speak proactively.

The app uses the official QQ OpenAPI:

- Access token: `https://api.bot.qq.com/app/getAppAccessToken`
- Direct message: `/v2/users/{user_openid}/messages`
- Group message: `/v2/groups/{group_openid}/messages`

Access tokens stay in memory only. They are not written to the credential store, settings, or logs. The app refreshes and retries the current message once only when QQ returns the explicit `err_code=40011027` (invalid or expired AccessToken).

## Configure and test

Each channel card supports:

- Enabling or disabling the channel;
- Entering and saving the required values;
- Sending a manual test push;
- Clearing saved credentials.

`Test push` sends a real message to the configured platform. Verify the destination before clicking it.

Sensitive fields are never returned in the status response. Saving a blank input preserves the saved value; use `Clear credentials` when you want to remove it. A configured QQ bot shows a `Keep saved type` option so reopening Settings does not accidentally change a group target into a direct message.

## Notification timing

- A successful manual claim for one plan sends one notification immediately.
- `Claim all`, automatic claims, and weekly scheduled claims send one success summary per enabled channel at the end of the round.
- A round with no confirmed success sends nothing.
- A success receipt that arrives after the claim wait timed out is not backfilled.
- Claim failures, interactive CAPTCHA verification, and retry-in-progress states do not send external notifications in this version.

Notification delivery is best effort. Network errors, provider rejection, or rate limiting never roll back a successful claim or block the next account. Apart from an explicit QQ token-expiry response, notifications are not retried automatically; this avoids duplicate messages when the provider accepted a request but the local request timed out.

## Credential security

- DingTalk Webhooks and signing secrets, PushPlus tokens, and QQ AppID/AppSecret/OpenID values are stored only in the operating system credential store.
- Plain `settings.json` contains channel enablement only, not sensitive values.
- Credentials are excluded from the account library, account backups, and `.zsb` exports.
- Credentials are not written to logs or returned in frontend state.
- Windows uses Windows Credential Manager; macOS uses Keychain; Linux uses Secret Service. Linux requires a working Secret Service provider. If it is unavailable, the app reports the problem and never falls back to a plaintext file.

Enterprise WeChat, OneBot/NapCat, the PushPlus QQ channel, and Windows system notifications are outside the current version scope.
