use super::{
    BackendError, CredentialVault, NotificationChannel, ProviderCredentials, SecretBackend,
    VaultError,
};
use sha2::{Digest, Sha256};
use std::path::Path;
use std::sync::Arc;

const SERVICE_NAME: &str = "com.zswitch.app";

struct PlatformKeyringBackend;

impl PlatformKeyringBackend {
    fn entry(key: &str) -> Result<keyring::Entry, BackendError> {
        keyring::Entry::new(SERVICE_NAME, key).map_err(|_| BackendError::Unavailable)
    }
}

impl SecretBackend for PlatformKeyringBackend {
    fn get(&self, key: &str) -> Result<Option<String>, BackendError> {
        match Self::entry(key)?.get_password() {
            Ok(value) => Ok(Some(value)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(_) => Err(BackendError::Unavailable),
        }
    }

    fn set(&self, key: &str, value: &str) -> Result<(), BackendError> {
        Self::entry(key)?
            .set_password(value)
            .map_err(|_| BackendError::Unavailable)
    }

    fn delete(&self, key: &str) -> Result<(), BackendError> {
        match Self::entry(key)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(_) => Err(BackendError::Unavailable),
        }
    }
}

pub struct KeyringVault {
    backend: Arc<dyn SecretBackend>,
}

impl Default for KeyringVault {
    fn default() -> Self {
        Self::new()
    }
}

impl KeyringVault {
    pub fn new() -> Self {
        Self {
            backend: Arc::new(PlatformKeyringBackend),
        }
    }

    #[cfg(test)]
    pub fn with_backend(backend: Arc<dyn SecretBackend>) -> Self {
        Self { backend }
    }

    fn key(channel: &NotificationChannel, store_dir: &Path) -> String {
        let digest = Sha256::digest(store_dir.to_string_lossy().as_bytes());
        let hash = digest
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>();
        format!("{}-{hash}", channel.as_str())
    }

    fn map_backend(result: Result<(), BackendError>) -> Result<(), VaultError> {
        result.map_err(|_| VaultError::BackendUnavailable)
    }
}

impl CredentialVault for KeyringVault {
    fn get(
        &self,
        channel: &NotificationChannel,
        store_dir: &Path,
    ) -> Result<Option<ProviderCredentials>, VaultError> {
        let raw = self
            .backend
            .get(&Self::key(channel, store_dir))
            .map_err(|_| VaultError::BackendUnavailable)?;
        raw.map(|value| {
            serde_json::from_str::<ProviderCredentials>(&value)
                .map_err(|_| VaultError::CorruptEntry)
                .and_then(|credentials| {
                    (credentials.channel() == *channel)
                        .then_some(credentials)
                        .ok_or(VaultError::ChannelMismatch)
                })
        })
        .transpose()
    }

    fn set(
        &self,
        channel: &NotificationChannel,
        store_dir: &Path,
        credentials: &ProviderCredentials,
    ) -> Result<(), VaultError> {
        if credentials.channel() != *channel {
            return Err(VaultError::ChannelMismatch);
        }
        let value = serde_json::to_string(credentials).map_err(|_| VaultError::CorruptEntry)?;
        Self::map_backend(self.backend.set(&Self::key(channel, store_dir), &value))
    }

    fn delete(&self, channel: &NotificationChannel, store_dir: &Path) -> Result<(), VaultError> {
        Self::map_backend(self.backend.delete(&Self::key(channel, store_dir)))
    }
}

#[cfg(test)]
mod tests {
    use super::super::{
        CredentialVault, KeyringVault, NotificationChannel, ProviderCredentials, SecretBackend,
    };
    use std::collections::HashMap;
    use std::path::Path;
    use std::sync::{Arc, Mutex};

    #[derive(Default)]
    struct MemoryBackend {
        values: Mutex<HashMap<String, String>>,
        forced_value: Mutex<Option<String>>,
    }

    impl SecretBackend for MemoryBackend {
        fn get(&self, key: &str) -> Result<Option<String>, super::super::BackendError> {
            if let Some(value) = self.forced_value.lock().unwrap().clone() {
                return Ok(Some(value));
            }
            Ok(self.values.lock().unwrap().get(key).cloned())
        }

        fn set(&self, key: &str, value: &str) -> Result<(), super::super::BackendError> {
            self.values
                .lock()
                .unwrap()
                .insert(key.to_string(), value.to_string());
            Ok(())
        }

        fn delete(&self, key: &str) -> Result<(), super::super::BackendError> {
            self.values.lock().unwrap().remove(key);
            Ok(())
        }
    }

    fn vault() -> (KeyringVault, Arc<MemoryBackend>) {
        let backend = Arc::new(MemoryBackend::default());
        (KeyringVault::with_backend(backend.clone()), backend)
    }

    fn pushplus(token: &str) -> ProviderCredentials {
        ProviderCredentials::PushPlus {
            token: token.to_string(),
        }
    }

    #[test]
    fn vault_entry_isolated_by_store_dir_and_channel() {
        let (vault, _) = vault();
        let first_dir = Path::new(r"C:\profiles\first");
        let second_dir = Path::new(r"C:\profiles\second");
        vault
            .set(
                &NotificationChannel::PushPlus,
                first_dir,
                &pushplus("first-secret"),
            )
            .unwrap();

        assert_eq!(
            vault
                .get(&NotificationChannel::PushPlus, first_dir)
                .unwrap(),
            Some(pushplus("first-secret"))
        );
        assert_eq!(
            vault
                .get(&NotificationChannel::PushPlus, second_dir)
                .unwrap(),
            None
        );
        assert_eq!(
            vault
                .get(&NotificationChannel::DingTalk, first_dir)
                .unwrap(),
            None
        );
    }

    #[test]
    fn delete_missing_entry_is_idempotent() {
        let (vault, _) = vault();
        let dir = Path::new(r"C:\profiles\missing");

        vault.delete(&NotificationChannel::Qq, dir).unwrap();
        assert_eq!(vault.get(&NotificationChannel::Qq, dir).unwrap(), None);
    }

    #[test]
    fn vault_errors_never_include_secret_values() {
        let (vault, backend) = vault();
        let dir = Path::new(r"C:\profiles\corrupt");
        *backend.forced_value.lock().unwrap() = Some("not-json-VALUE".to_string());

        let error = vault.get(&NotificationChannel::PushPlus, dir).unwrap_err();
        let rendered = format!("{error:?} {error}");
        assert!(!rendered.contains("VALUE"));
    }
}
