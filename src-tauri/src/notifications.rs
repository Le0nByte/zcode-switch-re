use serde::{Deserialize, Serialize};

pub mod dingtalk;
pub mod http;
pub mod pushplus;
pub mod qq;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum NotificationChannel {
    DingTalk,
    #[serde(rename = "pushplus")]
    PushPlus,
    Qq,
}

impl NotificationChannel {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::DingTalk => "dingtalk",
            Self::PushPlus => "pushplus",
            Self::Qq => "qq",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum QqTargetKind {
    C2c,
    Group,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum ProviderCredentials {
    #[serde(rename = "dingtalk")]
    DingTalk {
        webhook_url: String,
        sign_secret: Option<String>,
    },
    #[serde(rename = "pushplus")]
    PushPlus { token: String },
    #[serde(rename = "qq")]
    Qq {
        app_id: String,
        app_secret: String,
        target_openid: String,
        target_kind: QqTargetKind,
    },
}

impl ProviderCredentials {
    pub const fn channel(&self) -> NotificationChannel {
        match self {
            Self::DingTalk { .. } => NotificationChannel::DingTalk,
            Self::PushPlus { .. } => NotificationChannel::PushPlus,
            Self::Qq { .. } => NotificationChannel::Qq,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NotifyError {
    InvalidConfig,
    Transport,
    InvalidResponse,
    ProviderRejected { code: Option<i64> },
    DeliveryFailed,
}

impl std::fmt::Display for NotifyError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::InvalidConfig => f.write_str("notification configuration is invalid"),
            Self::Transport => f.write_str("notification provider is unavailable"),
            Self::InvalidResponse => {
                f.write_str("notification provider returned an invalid response")
            }
            Self::ProviderRejected { code: Some(code) } => {
                write!(f, "notification provider rejected the request ({code})")
            }
            Self::ProviderRejected { code: None } => {
                f.write_str("notification provider rejected the request")
            }
            Self::DeliveryFailed => f.write_str("one or more notification channels failed"),
        }
    }
}

impl std::error::Error for NotifyError {}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NotificationMessage {
    pub title: String,
    pub content: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BackendError {
    Unavailable,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VaultError {
    BackendUnavailable,
    CorruptEntry,
    ChannelMismatch,
}

impl std::fmt::Display for VaultError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let message = match self {
            Self::BackendUnavailable => "secure credential storage is unavailable",
            Self::CorruptEntry => "secure credential entry is invalid",
            Self::ChannelMismatch => "credential channel does not match the selected channel",
        };
        f.write_str(message)
    }
}

impl std::error::Error for VaultError {}

pub trait SecretBackend: Send + Sync {
    fn get(&self, key: &str) -> Result<Option<String>, BackendError>;
    fn set(&self, key: &str, value: &str) -> Result<(), BackendError>;
    fn delete(&self, key: &str) -> Result<(), BackendError>;
}

pub trait CredentialVault: Send + Sync {
    fn get(
        &self,
        channel: &NotificationChannel,
        store_dir: &std::path::Path,
    ) -> Result<Option<ProviderCredentials>, VaultError>;
    fn set(
        &self,
        channel: &NotificationChannel,
        store_dir: &std::path::Path,
        credentials: &ProviderCredentials,
    ) -> Result<(), VaultError>;
    fn delete(
        &self,
        channel: &NotificationChannel,
        store_dir: &std::path::Path,
    ) -> Result<(), VaultError>;
}

pub mod vault;
pub use vault::KeyringVault;

use crate::i18n::{self, Lang};
use crate::store::Settings;
use std::path::Path;
use std::sync::OnceLock;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NotificationWindowKind {
    Settings,
    Main,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct NotificationStatus {
    pub channel: NotificationChannel,
    pub enabled: bool,
    pub configured: bool,
    pub available: bool,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NotificationCredentialInput {
    pub webhook_url: Option<String>,
    pub sign_secret: Option<String>,
    pub token: Option<String>,
    pub app_id: Option<String>,
    pub app_secret: Option<String>,
    pub target_openid: Option<String>,
    pub target_kind: Option<QqTargetKind>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConfigError {
    Invalid,
    SaveFailed,
    ClearPending,
}

impl std::fmt::Display for ConfigError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Invalid => f.write_str("notification configuration is invalid"),
            Self::SaveFailed => f.write_str("notification settings could not be saved"),
            Self::ClearPending => {
                f.write_str("notification disabled; credentials were not cleared")
            }
        }
    }
}

impl std::error::Error for ConfigError {}

pub fn notification_window_allowed(label: &str, url: &str, kind: NotificationWindowKind) -> bool {
    let local_app = url == "tauri://localhost"
        || url.starts_with("tauri://localhost/")
        || url == "http://tauri.localhost"
        || url.starts_with("http://tauri.localhost/")
        || (cfg!(debug_assertions)
            && (url == "http://127.0.0.1:5173" || url.starts_with("http://127.0.0.1:5173/")));
    if !local_app {
        return false;
    }
    match kind {
        NotificationWindowKind::Settings => label == "settings",
        NotificationWindowKind::Main => label == "main",
    }
}

fn channel_enabled(settings: &Settings, channel: NotificationChannel) -> bool {
    match channel {
        NotificationChannel::DingTalk => settings.notification_dingtalk_enabled(),
        NotificationChannel::PushPlus => settings.notification_pushplus_enabled(),
        NotificationChannel::Qq => settings.notification_qq_enabled(),
    }
}

pub fn set_channel_enabled(settings: &mut Settings, channel: NotificationChannel, enabled: bool) {
    match channel {
        NotificationChannel::DingTalk => settings.notification_dingtalk_enabled = Some(enabled),
        NotificationChannel::PushPlus => settings.notification_pushplus_enabled = Some(enabled),
        NotificationChannel::Qq => settings.notification_qq_enabled = Some(enabled),
    }
}

fn trim_value(value: Option<String>, old: Option<&str>) -> Option<String> {
    match value.map(|value| value.trim().to_string()) {
        Some(value) if !value.is_empty() => Some(value),
        Some(_) | None => old.map(str::to_string),
    }
}

pub fn validate_credentials(credentials: &ProviderCredentials) -> Result<(), NotifyError> {
    match credentials {
        ProviderCredentials::DingTalk { webhook_url, .. } => {
            dingtalk::validate_webhook(webhook_url).map(|_| ())
        }
        ProviderCredentials::PushPlus { token } => {
            if token.trim().is_empty() {
                Err(NotifyError::InvalidConfig)
            } else {
                Ok(())
            }
        }
        ProviderCredentials::Qq {
            app_id,
            app_secret,
            target_openid,
            ..
        } => {
            if app_id.trim().is_empty() || app_secret.trim().is_empty() {
                return Err(NotifyError::InvalidConfig);
            }
            qq::validate_openid(target_openid)
        }
    }
}

pub fn merge_credentials(
    channel: NotificationChannel,
    existing: Option<ProviderCredentials>,
    input: NotificationCredentialInput,
) -> Result<ProviderCredentials, ConfigError> {
    let merged = match channel {
        NotificationChannel::DingTalk => {
            let (old_webhook, old_secret) = match existing {
                Some(ProviderCredentials::DingTalk {
                    webhook_url,
                    sign_secret,
                }) => (Some(webhook_url), sign_secret),
                Some(_) => return Err(ConfigError::Invalid),
                None => (None, None),
            };
            let webhook_url = trim_value(input.webhook_url, old_webhook.as_deref())
                .ok_or(ConfigError::Invalid)?;
            ProviderCredentials::DingTalk {
                webhook_url,
                sign_secret: trim_value(input.sign_secret, old_secret.as_deref()),
            }
        }
        NotificationChannel::PushPlus => {
            let old = match existing {
                Some(ProviderCredentials::PushPlus { token }) => Some(token),
                Some(_) => return Err(ConfigError::Invalid),
                None => None,
            };
            ProviderCredentials::PushPlus {
                token: trim_value(input.token, old.as_deref()).ok_or(ConfigError::Invalid)?,
            }
        }
        NotificationChannel::Qq => {
            let (old_app_id, old_secret, old_openid, old_kind) = match existing {
                Some(ProviderCredentials::Qq {
                    app_id,
                    app_secret,
                    target_openid,
                    target_kind,
                }) => (
                    Some(app_id),
                    Some(app_secret),
                    Some(target_openid),
                    Some(target_kind),
                ),
                Some(_) => return Err(ConfigError::Invalid),
                None => (None, None, None, None),
            };
            ProviderCredentials::Qq {
                app_id: trim_value(input.app_id, old_app_id.as_deref())
                    .ok_or(ConfigError::Invalid)?,
                app_secret: trim_value(input.app_secret, old_secret.as_deref())
                    .ok_or(ConfigError::Invalid)?,
                target_openid: trim_value(input.target_openid, old_openid.as_deref())
                    .ok_or(ConfigError::Invalid)?,
                target_kind: input.target_kind.or(old_kind).ok_or(ConfigError::Invalid)?,
            }
        }
    };
    validate_credentials(&merged).map_err(|_| ConfigError::Invalid)?;
    Ok(merged)
}

pub fn notification_statuses(
    settings: &Settings,
    store_dir: &Path,
    vault: &dyn CredentialVault,
) -> Vec<NotificationStatus> {
    [
        NotificationChannel::DingTalk,
        NotificationChannel::PushPlus,
        NotificationChannel::Qq,
    ]
    .into_iter()
    .map(|channel| match vault.get(&channel, store_dir) {
        Ok(credentials) => NotificationStatus {
            channel,
            enabled: channel_enabled(settings, channel),
            configured: credentials.is_some(),
            available: true,
        },
        Err(_) => NotificationStatus {
            channel,
            enabled: channel_enabled(settings, channel),
            configured: false,
            available: false,
        },
    })
    .collect()
}

pub fn clear_channel<S>(
    settings: &mut Settings,
    channel: NotificationChannel,
    store_dir: &Path,
    vault: &dyn CredentialVault,
    mut save: S,
) -> Result<NotificationStatus, ConfigError>
where
    S: FnMut(&Settings) -> Result<(), String>,
{
    set_channel_enabled(settings, channel, false);
    save(settings).map_err(|_| ConfigError::SaveFailed)?;
    vault
        .delete(&channel, store_dir)
        .map_err(|_| ConfigError::ClearPending)?;
    Ok(NotificationStatus {
        channel,
        enabled: false,
        configured: false,
        available: true,
    })
}

pub fn notify_error_text(lang: Lang, error: &NotifyError) -> String {
    match error {
        NotifyError::InvalidConfig => i18n::tr_lang(lang, "err.notify.invalid_config"),
        NotifyError::Transport => i18n::tr_lang(lang, "err.notify.transport"),
        NotifyError::InvalidResponse => i18n::tr_lang(lang, "err.notify.invalid_response"),
        NotifyError::ProviderRejected { code: Some(code) } => {
            i18n::tr_lang(lang, "err.notify.rejected").replace("{code}", &code.to_string())
        }
        NotifyError::ProviderRejected { code: None } => {
            i18n::tr_lang(lang, "err.notify.rejected_no_code")
        }
        NotifyError::DeliveryFailed => i18n::tr_lang(lang, "err.notify.delivery_failed"),
    }
}

pub fn notify_error_message(error: &NotifyError) -> String {
    notify_error_text(i18n::current(), error)
}

pub fn config_error_message(error: &ConfigError) -> String {
    match error {
        ConfigError::Invalid => i18n::tr("err.notify.invalid_config"),
        ConfigError::SaveFailed => i18n::tr("err.notify.save_failed"),
        ConfigError::ClearPending => i18n::tr("err.notify.clear_pending"),
    }
}

pub fn vault_error_message(error: &VaultError) -> String {
    match error {
        VaultError::BackendUnavailable => i18n::tr("err.notify.vault_unavailable"),
        VaultError::CorruptEntry => i18n::tr("err.notify.vault_corrupt"),
        VaultError::ChannelMismatch => i18n::tr("err.notify.vault_mismatch"),
    }
}

pub fn format_claim_time(claimed_at_ms: u64) -> String {
    let Ok(millis) = i64::try_from(claimed_at_ms) else {
        return String::new();
    };
    chrono::DateTime::from_timestamp_millis(millis)
        .map(|utc| {
            utc.with_timezone(&chrono::Local)
                .format("%Y-%m-%d %H:%M:%S")
                .to_string()
        })
        .unwrap_or_default()
}

pub fn dispatch_enabled_summaries<F>(
    settings: &Settings,
    store_dir: &Path,
    vault: &dyn CredentialVault,
    message: &NotificationMessage,
    mut send: F,
) -> Result<(), NotifyError>
where
    F: FnMut(
        NotificationChannel,
        &ProviderCredentials,
        &NotificationMessage,
    ) -> Result<(), NotifyError>,
{
    let mut failed = false;
    for channel in [
        NotificationChannel::DingTalk,
        NotificationChannel::PushPlus,
        NotificationChannel::Qq,
    ] {
        if !channel_enabled(settings, channel) {
            continue;
        }
        match vault.get(&channel, store_dir) {
            Ok(Some(credentials)) => {
                if send(channel, &credentials, message).is_err() {
                    failed = true;
                }
            }
            Ok(None) | Err(_) => failed = true,
        }
    }
    if failed {
        Err(NotifyError::DeliveryFailed)
    } else {
        Ok(())
    }
}

pub fn global_qq_token_cache() -> &'static qq::QqTokenCache {
    static CACHE: OnceLock<qq::QqTokenCache> = OnceLock::new();
    CACHE.get_or_init(qq::QqTokenCache::new)
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaimNotificationSummary {
    pub success_count: u32,
    pub plan_names: Vec<String>,
    pub claimed_at: u64,
}

pub fn send_provider(
    channel: NotificationChannel,
    credentials: &ProviderCredentials,
    message: &NotificationMessage,
    transport: &dyn http::NotificationHttp,
    qq_token_cache: &qq::QqTokenCache,
) -> Result<(), NotifyError> {
    if credentials.channel() != channel {
        return Err(NotifyError::InvalidConfig);
    }
    match channel {
        NotificationChannel::DingTalk => dingtalk::send_dingtalk(credentials, message, transport),
        NotificationChannel::PushPlus => pushplus::send_pushplus(credentials, message, transport),
        NotificationChannel::Qq => qq::send_qq(credentials, message, transport, qq_token_cache),
    }
}

#[cfg(test)]
mod config_tests {
    use super::*;
    use crate::store::Settings;
    use std::collections::HashMap;
    use std::path::Path;
    use std::sync::Mutex;

    #[derive(Default)]
    struct FakeVault {
        values: Mutex<HashMap<String, ProviderCredentials>>,
        delete_error: bool,
    }

    impl CredentialVault for FakeVault {
        fn get(
            &self,
            channel: &NotificationChannel,
            _store_dir: &Path,
        ) -> Result<Option<ProviderCredentials>, VaultError> {
            Ok(self.values.lock().unwrap().get(channel.as_str()).cloned())
        }

        fn set(
            &self,
            channel: &NotificationChannel,
            _store_dir: &Path,
            credentials: &ProviderCredentials,
        ) -> Result<(), VaultError> {
            self.values
                .lock()
                .unwrap()
                .insert(channel.as_str().to_string(), credentials.clone());
            Ok(())
        }

        fn delete(
            &self,
            channel: &NotificationChannel,
            _store_dir: &Path,
        ) -> Result<(), VaultError> {
            if self.delete_error {
                return Err(VaultError::BackendUnavailable);
            }
            self.values.lock().unwrap().remove(channel.as_str());
            Ok(())
        }
    }

    fn pushplus(token: &str) -> ProviderCredentials {
        ProviderCredentials::PushPlus {
            token: token.to_string(),
        }
    }

    #[test]
    fn notification_commands_allow_only_expected_window_and_origin() {
        assert!(notification_window_allowed(
            "settings",
            "tauri://localhost/settings.html",
            NotificationWindowKind::Settings,
        ));
        assert!(!notification_window_allowed(
            "main",
            "tauri://localhost/index.html",
            NotificationWindowKind::Settings,
        ));
        assert!(notification_window_allowed(
            "main",
            "tauri://localhost/index.html",
            NotificationWindowKind::Main,
        ));
        assert!(!notification_window_allowed(
            "captcha",
            "tauri://localhost/captcha.html",
            NotificationWindowKind::Main,
        ));
        assert!(!notification_window_allowed(
            "settings",
            "https://evil.example/settings.html",
            NotificationWindowKind::Settings,
        ));
    }

    #[test]
    fn notification_status_never_serializes_credentials() {
        let vault = FakeVault::default();
        vault
            .values
            .lock()
            .unwrap()
            .insert("pushplus".into(), pushplus("secret-token"));
        let statuses = notification_statuses(&Settings::default(), Path::new("C:/store"), &vault);
        let rendered = serde_json::to_string(&statuses).unwrap();
        assert!(!rendered.contains("secret-token"));
        assert!(rendered.contains("pushplus"));
    }

    #[test]
    fn notification_credentials_are_outside_settings_and_account_exports() {
        let settings = Settings::default();
        let rendered = serde_json::to_string(&settings).unwrap();
        assert!(!rendered.contains("secret-token"));
        assert!(!rendered.contains("webhook"));
        assert!(!rendered.contains("app_secret"));
    }

    #[test]
    fn blank_secret_fields_preserve_saved_credentials() {
        let existing = ProviderCredentials::DingTalk {
            webhook_url: "https://oapi.dingtalk.com/robot/send?access_token=old".into(),
            sign_secret: Some("old-secret".into()),
        };
        let input = NotificationCredentialInput {
            webhook_url: Some("  ".into()),
            sign_secret: Some(String::new()),
            ..Default::default()
        };
        let merged =
            merge_credentials(NotificationChannel::DingTalk, Some(existing.clone()), input)
                .unwrap();
        assert_eq!(merged, existing);
    }

    #[test]
    fn legacy_settings_default_notifications_off() {
        let settings: Settings = serde_json::from_str("{}").unwrap();
        assert!(!settings.notification_dingtalk_enabled());
        assert!(!settings.notification_pushplus_enabled());
        assert!(!settings.notification_qq_enabled());
    }

    #[test]
    fn notification_clear_saves_disabled_state_before_vault_delete() {
        let vault = FakeVault {
            delete_error: true,
            ..Default::default()
        };
        let mut settings = Settings {
            notification_pushplus_enabled: Some(true),
            ..Default::default()
        };
        let mut saved_disabled = false;
        let error = clear_channel(
            &mut settings,
            NotificationChannel::PushPlus,
            Path::new("C:/store"),
            &vault,
            |next| {
                saved_disabled = !next.notification_pushplus_enabled();
                Ok(())
            },
        )
        .unwrap_err();
        assert!(saved_disabled);
        assert!(!settings.notification_pushplus_enabled());
        assert!(error.to_string().contains("disabled"));
    }

    #[test]
    fn invalid_credentials_are_rejected_before_save() {
        let bad_dingtalk = merge_credentials(
            NotificationChannel::DingTalk,
            None,
            NotificationCredentialInput {
                webhook_url: Some("http://evil.example/robot/send?access_token=x".into()),
                ..Default::default()
            },
        );
        assert!(matches!(bad_dingtalk, Err(ConfigError::Invalid)));

        let bad_qq = merge_credentials(
            NotificationChannel::Qq,
            None,
            NotificationCredentialInput {
                app_id: Some("app-id".into()),
                app_secret: Some("secret".into()),
                target_openid: Some("../x?y=1".into()),
                target_kind: Some(QqTargetKind::C2c),
                ..Default::default()
            },
        );
        assert!(matches!(bad_qq, Err(ConfigError::Invalid)));
    }

    #[test]
    fn summary_dispatches_enabled_channels_and_reports_partial_failure() {
        let vault = FakeVault::default();
        vault.values.lock().unwrap().insert(
            "dingtalk".into(),
            ProviderCredentials::DingTalk {
                webhook_url: "https://oapi.dingtalk.com/robot/send?access_token=fake".into(),
                sign_secret: None,
            },
        );
        vault.values.lock().unwrap().insert(
            "qq".into(),
            ProviderCredentials::Qq {
                app_id: "app-id".into(),
                app_secret: "secret".into(),
                target_openid: "target-openid".into(),
                target_kind: QqTargetKind::C2c,
            },
        );
        let mut settings = Settings::default();
        set_channel_enabled(&mut settings, NotificationChannel::DingTalk, true);
        set_channel_enabled(&mut settings, NotificationChannel::Qq, true);
        let message = NotificationMessage {
            title: "t".into(),
            content: "body".into(),
        };
        let mut attempted = Vec::new();
        let result = dispatch_enabled_summaries(
            &settings,
            Path::new("C:/store"),
            &vault,
            &message,
            |channel, _, _| {
                attempted.push(channel);
                if channel == NotificationChannel::DingTalk {
                    Err(NotifyError::Transport)
                } else {
                    Ok(())
                }
            },
        );
        assert!(matches!(result, Err(NotifyError::DeliveryFailed)));
        assert_eq!(
            attempted,
            vec![NotificationChannel::DingTalk, NotificationChannel::Qq]
        );
    }

    #[test]
    fn summary_skips_disabled_channels_and_succeeds_when_all_sent() {
        let vault = FakeVault::default();
        vault.values.lock().unwrap().insert(
            "qq".into(),
            ProviderCredentials::Qq {
                app_id: "app-id".into(),
                app_secret: "secret".into(),
                target_openid: "target-openid".into(),
                target_kind: QqTargetKind::C2c,
            },
        );
        let mut settings = Settings::default();
        set_channel_enabled(&mut settings, NotificationChannel::Qq, true);
        let message = NotificationMessage {
            title: "t".into(),
            content: "body".into(),
        };
        let mut attempted = Vec::new();
        let result = dispatch_enabled_summaries(
            &settings,
            Path::new("C:/store"),
            &vault,
            &message,
            |channel, _, _| {
                attempted.push(channel);
                Ok(())
            },
        );
        assert!(result.is_ok());
        assert_eq!(attempted, vec![NotificationChannel::Qq]);
    }

    #[test]
    fn notification_errors_are_bilingual_and_sanitized() {
        let zh = notify_error_text(
            crate::i18n::Lang::Zh,
            &NotifyError::ProviderRejected { code: Some(903) },
        );
        let en = notify_error_text(crate::i18n::Lang::En, &NotifyError::DeliveryFailed);
        assert!(zh.contains("903"));
        assert!(zh.contains("通知"));
        assert!(en.contains("notification"));
        assert!(!en.contains("{code}"));
    }

    #[test]
    fn summary_time_is_formatted_for_provider() {
        let formatted = format_claim_time(1_700_000_000_123);
        assert_eq!(formatted.len(), 19);
        assert_eq!(formatted.chars().nth(4), Some('-'));
        assert_eq!(formatted.chars().nth(10), Some(' '));
        assert_eq!(formatted.chars().nth(13), Some(':'));
    }

    #[test]
    fn notification_config_reads_do_not_overwrite_other_settings() {
        let mut settings = Settings {
            gateway_enabled: Some(true),
            gateway_port: Some(9000),
            ..Default::default()
        };
        set_channel_enabled(&mut settings, NotificationChannel::Qq, true);
        assert!(settings.gateway_enabled());
        assert_eq!(settings.gateway_port(), 9000);
        assert!(settings.notification_qq_enabled());
    }
}
