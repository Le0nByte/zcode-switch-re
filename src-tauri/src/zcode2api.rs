use crate::i18n;
use crate::store::Account;
use crate::zcrypto;
use chrono::{SecondsFormat, Utc};
use serde::Serialize;
use serde_json::{Map, Value};
use std::collections::BTreeMap;
use std::fs;
use std::io::Write;
use std::path::Path;
use uuid::Uuid;

pub const FORMAT: &str = "zcode2api-accounts";
pub const VERSION: u8 = 1;
pub const MAX_ACCOUNTS: usize = 10_000;
pub const MAX_EXPORT_BYTES: usize = 30 * 1024 * 1024;
pub const MAX_TOKEN_BYTES: usize = 128 * 1024;
const MAX_DEVICE_MID_BYTES: usize = 512;
const MAX_TOKEN_KEYS: usize = 32;

const PROFILE_KEYS: [&str; 9] = [
    "user_id",
    "id",
    "name",
    "username",
    "displayName",
    "email",
    "customerNumber",
    "customerName",
    "nickName",
];

#[derive(Serialize, Debug, Clone, PartialEq)]
struct TransferEntry {
    label: String,
    family: String,
    device_mid: String,
    tokens: BTreeMap<String, String>,
}

#[derive(Serialize, Debug, Clone)]
struct TransferFile {
    format: &'static str,
    version: u8,
    exported_at: String,
    accounts: Vec<TransferEntry>,
}

pub fn export_json(accounts: &[Account], home: &Path) -> Result<String, String> {
    let exported_at = Utc::now().to_rfc3339_opts(SecondsFormat::Secs, true);
    let file = build_export_at(accounts, home, &exported_at)?;
    let body = serde_json::to_string_pretty(&file)
        .map_err(|e| i18n::trf("err.serialize", &[("e", &e.to_string())]))?
        + "\n";
    ensure_export_size(body.len())?;
    Ok(body)
}

pub fn export_to_path(path: &Path, accounts: &[Account], home: &Path) -> Result<(), String> {
    let body = export_json(accounts, home)?;
    write_private_atomic(path, &body)
}

fn build_export_at(
    accounts: &[Account],
    home: &Path,
    exported_at: &str,
) -> Result<TransferFile, String> {
    validate_account_count(accounts.len())?;
    let secret = zcrypto::default_secret(home);
    let mut entries = Vec::with_capacity(accounts.len());
    for account in accounts {
        let entry = export_entry(account, &secret)
            .map_err(|reason| i18n::trf("err.z2a.account", &[("name", &account.name), ("reason", &reason)]))?;
        entries.push(entry);
    }
    Ok(TransferFile {
        format: FORMAT,
        version: VERSION,
        exported_at: exported_at.to_string(),
        accounts: entries,
    })
}

fn validate_account_count(count: usize) -> Result<(), String> {
    if count == 0 {
        return Err(i18n::tr("err.export.empty_short"));
    }
    if count > MAX_ACCOUNTS {
        return Err(i18n::tr("err.z2a.too_many"));
    }
    Ok(())
}

fn ensure_export_size(size: usize) -> Result<(), String> {
    if size > MAX_EXPORT_BYTES {
        Err(i18n::tr("err.z2a.too_large"))
    } else {
        Ok(())
    }
}

fn export_entry(account: &Account, secret: &str) -> Result<TransferEntry, String> {
    let creds = &account.credentials;
    let jwt = read_required(creds, "zcodejwttoken", secret, "err.z2a.no_jwt")?;
    let identity = validate_jwt(&jwt)?;
    validate_token_value("zcode_jwt", &jwt)?;

    let provider = resolve_provider(creds, secret)?;
    let profile = parse_profile(creds, provider, &identity, secret)?;
    let mut tokens = BTreeMap::new();
    put_token(&mut tokens, "zcode_jwt", &jwt)?;

    match provider {
        "zai" => {
            let access = read_required(creds, "oauth:zai:access_token", secret, "err.z2a.no_oauth")?;
            put_token(&mut tokens, "active_provider", "zai")?;
            put_token(&mut tokens, "oauth_access", &access)?;
            put_token(&mut tokens, "provider_access_token", &access)?;
            put_token(&mut tokens, "provider_access_kind", "oauth")?;
            put_optional(&mut tokens, "provider_user_info", profile.normalized)?;
            let refresh = read_optional(creds, "oauth:zai:refresh_token", secret)?;
            put_optional(&mut tokens, "refresh_token", refresh)?;
            let revision = read_optional(creds, "oauth:session_revision", secret)?;
            put_optional(&mut tokens, "session_revision", revision)?;
            Ok(TransferEntry {
                label: clean_label(&account.name),
                family: "zai".into(),
                device_mid: clean_device_mid(account.virtual_device_mid.as_deref()),
                tokens,
            })
        }
        "bigmodel" => {
            let business = match read_optional(creds, "oauth:bigmodel:access_token", secret)? {
                Some(v) => v,
                None => read_required(creds, "auth_token", secret, "err.z2a.no_business")?,
            };
            let customer = profile
                .customer_number
                .clone()
                .or_else(|| jwt_customer_id(&jwt));
            put_token(&mut tokens, "active_provider", "bigmodel")?;
            put_token(&mut tokens, "business_token", &business)?;
            put_token(&mut tokens, "provider_access_token", &business)?;
            put_token(&mut tokens, "provider_access_kind", "business")?;
            put_optional(&mut tokens, "business_customer_id", customer)?;
            put_optional(&mut tokens, "provider_user_info", profile.normalized)?;
            let refresh = match read_optional(creds, "oauth:bigmodel:refresh_token", secret)? {
                Some(v) => Some(v),
                None => read_optional(creds, "refresh_token", secret)?,
            };
            put_optional(&mut tokens, "refresh_token", refresh)?;
            let revision = read_optional(creds, "oauth:session_revision", secret)?;
            put_optional(&mut tokens, "session_revision", revision)?;
            Ok(TransferEntry {
                label: clean_label(&account.name),
                family: "bigmodel".into(),
                device_mid: clean_device_mid(account.virtual_device_mid.as_deref()),
                tokens,
            })
        }
        "zai_cn" => {
            let linked = parse_linked_bigmodel(creds, &identity, secret)?;
            let provider_access = read_optional(creds, "oauth:zai_cn:access_token", secret)?;
            put_token(&mut tokens, "active_provider", "zai_cn")?;
            put_token(&mut tokens, "business_token", &linked.access_token)?;
            put_token(&mut tokens, "business_customer_id", &linked.customer_id)?;
            put_token(&mut tokens, "linked_bigmodel", &linked.normalized)?;
            put_optional(&mut tokens, "provider_access_token", provider_access)?;
            put_token(&mut tokens, "provider_access_kind", "oauth")?;
            put_optional(&mut tokens, "provider_user_info", profile.normalized)?;
            let refresh = read_optional(creds, "oauth:zai_cn:refresh_token", secret)?;
            put_optional(&mut tokens, "refresh_token", refresh)?;
            let revision = read_optional(creds, "oauth:session_revision", secret)?;
            put_optional(&mut tokens, "session_revision", revision)?;
            Ok(TransferEntry {
                label: clean_label(&account.name),
                family: "bigmodel".into(),
                device_mid: clean_device_mid(account.virtual_device_mid.as_deref()),
                tokens,
            })
        }
        _ => Err(i18n::tr("err.z2a.bad_provider")),
    }
    .and_then(|entry| {
        validate_token_map(&entry.tokens)?;
        Ok(entry)
    })
}

fn validate_token_map(tokens: &BTreeMap<String, String>) -> Result<(), String> {
    if tokens.is_empty() || tokens.len() > MAX_TOKEN_KEYS {
        return Err(i18n::trf("err.z2a.bad_value", &[("key", "tokens")]));
    }
    for (key, value) in tokens {
        if key.is_empty() || key.len() > 100 {
            return Err(i18n::trf("err.z2a.bad_value", &[("key", key)]));
        }
        validate_token_value(key, value)?;
    }
    Ok(())
}

fn validate_token_value(key: &str, value: &str) -> Result<(), String> {
    if value.starts_with("enc:") {
        return Err(i18n::trf("err.z2a.bad_value", &[("key", key)]));
    }
    if value.contains('\r') || value.contains('\n') || value.contains('\0') {
        return Err(i18n::trf("err.z2a.control", &[("key", key)]));
    }
    if value.len() > MAX_TOKEN_BYTES {
        return Err(i18n::trf("err.z2a.too_long", &[("key", key)]));
    }
    Ok(())
}

fn put_token(
    tokens: &mut BTreeMap<String, String>,
    key: &str,
    value: &str,
) -> Result<(), String> {
    validate_token_value(key, value)?;
    tokens.insert(key.to_string(), value.to_string());
    Ok(())
}

fn put_optional(
    tokens: &mut BTreeMap<String, String>,
    key: &str,
    value: Option<String>,
) -> Result<(), String> {
    if let Some(value) = value {
        put_token(tokens, key, &value)?;
    }
    Ok(())
}

fn read_cred(creds: &Value, key: &str, secret: &str) -> Result<Option<String>, String> {
    let map = creds
        .as_object()
        .ok_or_else(|| i18n::trf("err.z2a.bad_type", &[("key", "credentials")]))?;
    let Some(value) = map.get(key) else {
        return Ok(None);
    };
    if value.is_null() {
        return Ok(None);
    }
    let raw = value
        .as_str()
        .ok_or_else(|| i18n::trf("err.z2a.bad_type", &[("key", key)]))?;
    if raw.is_empty() {
        return Ok(Some(String::new()));
    }
    if zcrypto::is_encrypted(raw) {
        return zcrypto::decrypt_with_secret(raw, secret)
            .map(Some)
            .map_err(|_| i18n::trf("err.z2a.decrypt", &[("key", key)]));
    }
    if raw.starts_with("enc:") {
        return Err(i18n::trf("err.z2a.decrypt", &[("key", key)]));
    }
    Ok(Some(raw.to_string()))
}

fn read_optional(creds: &Value, key: &str, secret: &str) -> Result<Option<String>, String> {
    Ok(read_cred(creds, key, secret)?.filter(|v| !v.trim().is_empty()))
}

fn read_required(
    creds: &Value,
    key: &str,
    secret: &str,
    missing_key: &str,
) -> Result<String, String> {
    read_optional(creds, key, secret)?.ok_or_else(|| i18n::tr(missing_key))
}

fn resolve_provider(creds: &Value, secret: &str) -> Result<&'static str, String> {
    if let Some(raw) = read_cred(creds, "oauth:active_provider", secret)? {
        let provider = raw.trim();
        if !provider.is_empty() {
            return match provider {
                "zai" => Ok("zai"),
                "bigmodel" => Ok("bigmodel"),
                "zai_cn" => Ok("zai_cn"),
                _ => Err(i18n::tr("err.z2a.bad_provider")),
            };
        }
    }
    let mut candidates: Vec<&'static str> = Vec::new();
    for (key, provider) in [
        ("oauth:zai:access_token", "zai"),
        ("oauth:bigmodel:access_token", "bigmodel"),
        ("auth_token", "bigmodel"),
        ("oauth:zai_cn:access_token", "zai_cn"),
    ] {
        if let Some(value) = read_optional(creds, key, secret)? {
            if !value.trim().is_empty() && !candidates.contains(&provider) {
                candidates.push(provider);
            }
        }
    }
    match candidates.as_slice() {
        [provider] => Ok(*provider),
        _ => Err(i18n::tr("err.z2a.no_provider")),
    }
}

fn validate_jwt(token: &str) -> Result<String, String> {
    let parts: Vec<&str> = token.split('.').collect();
    if parts.len() != 3 {
        return Err(i18n::tr("err.z2a.bad_jwt"));
    }
    let payload = zcrypto::decode_jwt(token).ok_or_else(|| i18n::tr("err.z2a.bad_jwt"))?;
    let identity = first_identity(&payload).unwrap_or_default();
    if identity.is_empty() {
        return Err(i18n::tr("err.z2a.bad_jwt"));
    }
    Ok(identity)
}

fn first_identity(payload: &Value) -> Option<String> {
    for key in ["user_id", "sub", "id"] {
        if let Some(value) = payload.get(key) {
            if !value.is_null() {
                return go_str(value);
            }
        }
    }
    None
}

fn go_str(value: &Value) -> Option<String> {
    match value {
        Value::Null => None,
        Value::String(s) => Some(s.clone()),
        Value::Number(n) => Some(n.to_string()),
        Value::Bool(b) => Some(b.to_string()),
        other => Some(other.to_string()),
    }
}

fn go_truth(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::String(s) => !s.is_empty(),
        Value::Number(n) => n.as_f64().unwrap_or(0.0) != 0.0,
        Value::Array(_) | Value::Object(_) => true,
    }
}

fn jwt_customer_id(token: &str) -> Option<String> {
    let payload = zcrypto::decode_jwt(token)?;
    let value = payload.get("customer_id").filter(|v| !v.is_null())?;
    go_str(value).filter(|v| !v.trim().is_empty())
}

struct ProfileInfo {
    normalized: Option<String>,
    customer_number: Option<String>,
}

fn parse_profile(
    creds: &Value,
    provider: &str,
    identity: &str,
    secret: &str,
) -> Result<ProfileInfo, String> {
    let key = format!("oauth:{provider}:user_info");
    let Some(raw) = read_optional(creds, &key, secret)? else {
        return Ok(ProfileInfo {
            normalized: None,
            customer_number: None,
        });
    };
    let parsed: Value = serde_json::from_str(&raw).map_err(|_| i18n::tr("err.z2a.bad_profile"))?;
    let Value::Object(obj) = parsed else {
        return Err(i18n::tr("err.z2a.bad_profile"));
    };
    if let Some(uid) = obj.get("user_id").filter(|v| go_truth(v)) {
        if go_str(uid).unwrap_or_default() != identity {
            return Err(i18n::tr("err.z2a.bad_profile"));
        }
    }
    let mut filtered = Map::new();
    for key in PROFILE_KEYS {
        if let Some(Value::String(value)) = obj.get(key) {
            if !value.trim().is_empty() {
                filtered.insert(key.to_string(), Value::String(value.clone()));
            }
        }
    }
    let customer_number = obj
        .get("customerNumber")
        .and_then(Value::as_str)
        .filter(|v| !v.trim().is_empty())
        .map(String::from);
    Ok(ProfileInfo {
        normalized: (!filtered.is_empty()).then(|| Value::Object(filtered).to_string()),
        customer_number,
    })
}

struct LinkedBigModel {
    normalized: String,
    customer_id: String,
    access_token: String,
}

fn parse_linked_bigmodel(
    creds: &Value,
    identity: &str,
    secret: &str,
) -> Result<LinkedBigModel, String> {
    let Some(raw) = read_optional(creds, "oauth:linked_bigmodel", secret)? else {
        return Err(i18n::tr("err.z2a.no_linked"));
    };
    let parsed: Value = serde_json::from_str(&raw).map_err(|_| i18n::tr("err.z2a.bad_linked"))?;
    let Value::Object(obj) = parsed else {
        return Err(i18n::tr("err.z2a.bad_linked"));
    };
    let field = |keys: &[&str]| -> Option<String> {
        keys.iter()
            .find_map(|key| obj.get(*key).and_then(go_str))
    };
    let user_id = field(&["userId", "user_id"]).ok_or_else(|| i18n::tr("err.z2a.bad_linked"))?;
    if user_id != identity {
        return Err(i18n::tr("err.z2a.bad_linked"));
    }
    let customer_id = field(&["customerId", "customer_id"])
        .filter(|v| !v.trim().is_empty())
        .ok_or_else(|| i18n::tr("err.z2a.bad_linked"))?;
    let access_token = field(&["accessToken", "access_token"])
        .filter(|v| !v.trim().is_empty())
        .ok_or_else(|| i18n::tr("err.z2a.bad_linked"))?;
    #[derive(Serialize)]
    struct Normalized<'a> {
        #[serde(rename = "userId")]
        user_id: &'a str,
        #[serde(rename = "customerId")]
        customer_id: &'a str,
        #[serde(rename = "accessToken")]
        access_token: &'a str,
    }
    let normalized = serde_json::to_string(&Normalized {
        user_id: &user_id,
        customer_id: &customer_id,
        access_token: &access_token,
    })
    .map_err(|_| i18n::tr("err.z2a.bad_linked"))?;
    Ok(LinkedBigModel {
        normalized,
        customer_id,
        access_token,
    })
}

fn clean_label(name: &str) -> String {
    name.chars().take(200).collect()
}

fn clean_device_mid(mid: Option<&str>) -> String {
    let Some(raw) = mid else {
        return String::new();
    };
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > MAX_DEVICE_MID_BYTES
        || trimmed.contains('\r')
        || trimmed.contains('\n')
        || trimmed.contains('\0')
    {
        return String::new();
    }
    trimmed.to_string()
}

fn write_private_atomic(path: &Path, body: &str) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)
                .map_err(|e| i18n::trf("err.mkdir", &[("e", &e.to_string())]))?;
        }
    }
    let tmp = path.with_extension(format!("tmp-{}", Uuid::new_v4().simple()));
    let write_result = (|| -> std::io::Result<()> {
        let mut opts = fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut file = opts.open(&tmp)?;
        file.write_all(body.as_bytes())?;
        file.sync_all()?;
        Ok(())
    })();
    if let Err(e) = write_result {
        let _ = fs::remove_file(&tmp);
        return Err(i18n::trf(
            "err.write_file",
            &[
                ("path", &path.display().to_string()),
                ("e", &e.to_string()),
            ],
        ));
    }
    if let Err(e) = fs::rename(&tmp, path) {
        let _ = fs::remove_file(&tmp);
        return Err(i18n::trf(
            "err.rename_fail",
            &[
                ("path", &path.display().to_string()),
                ("e", &e.to_string()),
            ],
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::Account;
    use crate::zcrypto;
    use aes_gcm::aead::{Aead, KeyInit};
    use aes_gcm::{Aes256Gcm, Nonce};
    use base64::engine::general_purpose::URL_SAFE_NO_PAD;
    use base64::Engine;
    use chrono::SecondsFormat;
    use serde_json::{json, Value};
    use sha2::{Digest, Sha256};
    use std::fs;
    use std::path::Path;
    use uuid::Uuid;

    const HOME: &str = "/tmp/zsw-z2a-home";

    fn account(name: &str, creds: Value) -> Account {
        Account {
            id: "acct-id".into(),
            name: name.into(),
            created_at: String::new(),
            updated_at: String::new(),
            hash: String::new(),
            credentials: creds,
            config: None,
            virtual_device_mid: Some("mid-1".into()),
            virtual_arms_uid: None,
        }
    }

    fn b64(v: &Value) -> String {
        URL_SAFE_NO_PAD.encode(v.to_string().as_bytes())
    }

    fn jwt(payload: Value) -> String {
        format!("{}.{}.sig", b64(&json!({"alg":"none"})), b64(&payload))
    }

    fn encrypt_v1(plain: &str, home: &Path) -> String {
        let secret = zcrypto::default_secret(home);
        let key = Sha256::digest(secret.as_bytes());
        let cipher = Aes256Gcm::new_from_slice(&key).unwrap();
        let nonce = [7u8; 12];
        let combined = cipher
            .encrypt(Nonce::from_slice(&nonce), plain.as_bytes())
            .unwrap();
        let (ct, tag) = combined.split_at(combined.len() - 16);
        format!(
            "enc:v1:{}.{}.{}",
            URL_SAFE_NO_PAD.encode(nonce),
            URL_SAFE_NO_PAD.encode(tag),
            URL_SAFE_NO_PAD.encode(ct)
        )
    }

    fn entry_of(acc: &Account, home: &Path) -> Value {
        let body = export_json(std::slice::from_ref(acc), home).unwrap();
        let v: Value = serde_json::from_str(&body).unwrap();
        v["accounts"][0].clone()
    }

    fn err_of(acc: &Account, home: &Path) -> String {
        export_json(std::slice::from_ref(acc), home).unwrap_err()
    }

    fn jwt_identity(token: &str) -> String {
        let parts: Vec<&str> = token.split('.').collect();
        assert_eq!(parts.len(), 3, "jwt must have 3 parts");
        let bytes = URL_SAFE_NO_PAD
            .decode(parts[1].trim_end_matches('='))
            .unwrap();
        let p: Value = serde_json::from_slice(&bytes).unwrap();
        for key in ["user_id", "sub", "id"] {
            if let Some(v) = p.get(key).filter(|v| !v.is_null()) {
                return match v {
                    Value::String(s) => s.clone(),
                    Value::Number(n) => n.to_string(),
                    Value::Bool(b) => b.to_string(),
                    other => other.to_string(),
                };
            }
        }
        String::new()
    }

    /// Mirrors the validation rules of zcode2api TransferEntry.Validate.
    fn assert_zcode2api_valid(entry: &Value) {
        let family = entry["family"].as_str().unwrap();
        assert!(family == "zai" || family == "bigmodel");
        let tokens = entry["tokens"].as_object().unwrap();
        assert!(tokens.len() >= 1 && tokens.len() <= 32);
        for (k, v) in tokens {
            let v = v.as_str().unwrap();
            assert!(!k.is_empty() && k.len() <= 100);
            assert!(v.len() <= 128 << 10);
            assert!(!v.contains('\r') && !v.contains('\n') && !v.contains('\0'));
            assert!(!v.starts_with("enc:"));
        }
        let provider = tokens
            .get("active_provider")
            .and_then(|v| v.as_str())
            .filter(|v| !v.is_empty())
            .unwrap_or(family);
        assert!(matches!(provider, "zai" | "bigmodel" | "zai_cn"));
        assert_eq!(if provider == "zai_cn" { "bigmodel" } else { provider }, family);
        assert!(entry["label"].as_str().unwrap().chars().count() <= 200);
        let mid = entry["device_mid"].as_str().unwrap();
        assert!(mid.len() <= 512 && !mid.contains(['\r', '\n', '\0']));
        let zcode_jwt = tokens.get("zcode_jwt").and_then(|v| v.as_str()).unwrap();
        assert!(!zcode_jwt.is_empty());
        let identity = jwt_identity(zcode_jwt);
        assert!(!identity.is_empty());
        if let Some(cid) = entry.get("customer_id").and_then(|v| v.as_str()) {
            assert_eq!(cid, identity);
        }
        if let Some(raw) = tokens.get("provider_user_info").and_then(|v| v.as_str()) {
            let profile: Value = serde_json::from_str(raw).unwrap();
            assert!(profile.is_object());
            if let Some(uid) = profile.get("user_id").filter(|v| !v.is_null()) {
                if !matches!(uid, Value::String(s) if s.is_empty()) {
                    assert_eq!(uid.as_str().unwrap(), identity);
                }
            }
        }
        if let Some(raw) = tokens.get("linked_bigmodel").and_then(|v| v.as_str()) {
            let linked: Value = serde_json::from_str(raw).unwrap();
            assert_eq!(linked["userId"].as_str().unwrap(), identity);
            assert!(!linked["customerId"].as_str().unwrap().is_empty());
            assert!(!linked["accessToken"].as_str().unwrap().is_empty());
            if provider == "zai_cn" {
                if let Some(bt) = tokens.get("business_token").and_then(|v| v.as_str()) {
                    if !bt.is_empty() {
                        assert_eq!(bt, linked["accessToken"].as_str().unwrap());
                    }
                }
                if let Some(bc) = tokens.get("business_customer_id").and_then(|v| v.as_str()) {
                    if !bc.is_empty() {
                        assert_eq!(bc, linked["customerId"].as_str().unwrap());
                    }
                }
            }
        }
        if let Some(kind) = tokens.get("provider_access_kind").and_then(|v| v.as_str()) {
            assert!(kind == "business" || kind == "oauth");
        }
        if provider == "zai"
            && tokens.get("provider_access_kind").and_then(|v| v.as_str()) == Some("oauth")
        {
            if let Some(oa) = tokens
                .get("oauth_access")
                .and_then(|v| v.as_str())
                .filter(|v| !v.is_empty())
            {
                assert_eq!(
                    oa,
                    tokens
                        .get("provider_access_token")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                );
            }
        }
    }

    #[test]
    fn zai_maps_oauth_access_profile_and_metadata() {
        let home = Path::new(HOME);
        let token = jwt(json!({"user_id": "user-1"}));
        let creds = json!({
            "zcodejwttoken": token,
            "oauth:active_provider": "zai",
            "oauth:zai:access_token": "zai-access",
            "oauth:zai:refresh_token": "zai-refresh",
            "oauth:zai:user_info": "{\"email\":\"a@b.c\",\"name\":\"Nick\",\"user_id\":\"user-1\",\"avatar\":\"drop\"}",
            "oauth:session_revision": "rev-1",
        });
        let entry = entry_of(&account("zai acct", creds), home);
        assert_eq!(entry["label"], "zai acct");
        assert_eq!(entry["family"], "zai");
        assert!(entry.get("customer_id").is_none());
        assert_eq!(entry["device_mid"], "mid-1");
        let tokens = entry["tokens"].as_object().unwrap();
        assert_eq!(tokens["zcode_jwt"], token);
        assert_eq!(tokens["active_provider"], "zai");
        assert_eq!(tokens["oauth_access"], "zai-access");
        assert_eq!(tokens["provider_access_token"], "zai-access");
        assert_eq!(tokens["provider_access_kind"], "oauth");
        assert_eq!(tokens["refresh_token"], "zai-refresh");
        assert_eq!(tokens["session_revision"], "rev-1");
        let profile: Value =
            serde_json::from_str(tokens["provider_user_info"].as_str().unwrap()).unwrap();
        assert_eq!(profile["email"], "a@b.c");
        assert_eq!(profile["name"], "Nick");
        assert_eq!(profile["user_id"], "user-1");
        assert!(profile.get("avatar").is_none());
        assert_zcode2api_valid(&entry);
    }

    #[test]
    fn bigmodel_maps_business_token_and_customer_id() {
        let home = Path::new(HOME);
        let token = jwt(json!({"user_id": "user-2", "customer_id": "jwt-customer"}));
        let creds = json!({
            "zcodejwttoken": token,
            "oauth:active_provider": "bigmodel",
            "oauth:bigmodel:access_token": "biz-token",
            "oauth:bigmodel:refresh_token": "biz-refresh",
            "oauth:bigmodel:user_info": "{\"id\":\"user-2\",\"customerNumber\":\"cust-profile\",\"name\":\"Biz\",\"extra\":\"drop\"}",
        });
        let entry = entry_of(&account("biz acct", creds), home);
        assert_eq!(entry["family"], "bigmodel");
        let tokens = entry["tokens"].as_object().unwrap();
        assert_eq!(tokens["active_provider"], "bigmodel");
        assert_eq!(tokens["business_token"], "biz-token");
        assert_eq!(tokens["provider_access_token"], "biz-token");
        assert_eq!(tokens["provider_access_kind"], "business");
        assert_eq!(tokens["business_customer_id"], "cust-profile");
        assert_eq!(tokens["refresh_token"], "biz-refresh");
        assert!(tokens.get("oauth_access").is_none());
        let profile: Value =
            serde_json::from_str(tokens["provider_user_info"].as_str().unwrap()).unwrap();
        assert_eq!(profile["customerNumber"], "cust-profile");
        assert!(profile.get("extra").is_none());
        assert_zcode2api_valid(&entry);
    }

    #[test]
    fn legacy_bigmodel_auth_token_and_provider_inference_work() {
        let home = Path::new(HOME);
        let token = jwt(json!({"user_id": "user-legacy", "customer_id": "cust-jwt"}));
        let creds = json!({
            "zcodejwttoken": token,
            "auth_token": "legacy-biz",
            "refresh_token": "legacy-refresh",
        });
        let entry = entry_of(&account("legacy biz", creds), home);
        assert_eq!(entry["family"], "bigmodel");
        let tokens = entry["tokens"].as_object().unwrap();
        assert_eq!(tokens["active_provider"], "bigmodel");
        assert_eq!(tokens["business_token"], "legacy-biz");
        assert_eq!(tokens["provider_access_token"], "legacy-biz");
        assert_eq!(tokens["provider_access_kind"], "business");
        assert_eq!(tokens["business_customer_id"], "cust-jwt");
        assert_eq!(tokens["refresh_token"], "legacy-refresh");
        assert_zcode2api_valid(&entry);
    }

    #[test]
    fn zai_cn_normalizes_linked_bigmodel_and_business_fields() {
        let home = Path::new(HOME);
        let token = jwt(json!({"user_id": "user-3"}));
        let creds = json!({
            "zcodejwttoken": token,
            "oauth:active_provider": "zai_cn",
            "oauth:zai_cn:access_token": "cn-provider-token",
            "oauth:zai_cn:refresh_token": "cn-refresh",
            "oauth:zai_cn:user_info": "{\"email\":\"cn@example.com\",\"id\":\"user-3\"}",
            "oauth:linked_bigmodel": "{\"userId\":\"user-3\",\"customerId\":\"cust-3\",\"accessToken\":\"linked-token\",\"extra\":\"drop\"}",
        });
        let entry = entry_of(&account("cn acct", creds), home);
        assert_eq!(entry["family"], "bigmodel");
        let tokens = entry["tokens"].as_object().unwrap();
        assert_eq!(tokens["active_provider"], "zai_cn");
        assert_eq!(tokens["business_token"], "linked-token");
        assert_eq!(tokens["business_customer_id"], "cust-3");
        assert_eq!(tokens["provider_access_token"], "cn-provider-token");
        assert_eq!(tokens["provider_access_kind"], "oauth");
        assert_eq!(tokens["refresh_token"], "cn-refresh");
        let linked: Value =
            serde_json::from_str(tokens["linked_bigmodel"].as_str().unwrap()).unwrap();
        assert_eq!(linked.as_object().unwrap().len(), 3);
        assert_eq!(linked["userId"], "user-3");
        assert_eq!(linked["customerId"], "cust-3");
        assert_eq!(linked["accessToken"], "linked-token");
        let profile: Value =
            serde_json::from_str(tokens["provider_user_info"].as_str().unwrap()).unwrap();
        assert_eq!(profile["email"], "cn@example.com");
        assert_zcode2api_valid(&entry);
    }

    #[test]
    fn encrypted_v1_credentials_are_decrypted_before_export() {
        let home = Path::new(HOME);
        let token = jwt(json!({"user_id": "user-enc"}));
        let creds = json!({
            "zcodejwttoken": encrypt_v1(&token, home),
            "oauth:active_provider": encrypt_v1("zai", home),
            "oauth:zai:access_token": encrypt_v1("enc-access", home),
            "oauth:zai:user_info": encrypt_v1("{\"email\":\"enc@example.com\",\"user_id\":\"user-enc\"}", home),
        });
        let entry = entry_of(&account("enc v1 acct", creds), home);
        let tokens = entry["tokens"].as_object().unwrap();
        assert_eq!(tokens["zcode_jwt"], token);
        assert_eq!(tokens["active_provider"], "zai");
        assert_eq!(tokens["oauth_access"], "enc-access");
        assert_eq!(tokens["provider_access_token"], "enc-access");
        assert_eq!(tokens["provider_access_kind"], "oauth");
        assert!(tokens.get("session_revision").is_none());
        let profile: Value =
            serde_json::from_str(tokens["provider_user_info"].as_str().unwrap()).unwrap();
        assert_eq!(profile["email"], "enc@example.com");
        assert_zcode2api_valid(&entry);
    }

    #[test]
    fn encrypted_v2_or_undecryptable_credentials_fail_with_account_name() {
        let home = Path::new(HOME);
        let token = jwt(json!({"user_id": "user-v2"}));
        let v2 = json!({
            "zcodejwttoken": token,
            "oauth:active_provider": "zai",
            "oauth:zai:access_token": "enc:v2:os:0123456789abcdef01234567:super-secret-tail",
        });
        let err = err_of(&account("BadV2 Account", v2), home);
        assert!(err.contains("BadV2 Account"), "err was {err}");
        assert!(err.contains("oauth:zai:access_token"), "err was {err}");
        assert!(!err.contains("super-secret-tail"), "err leaked token: {err}");

        let bad_v1 = json!({
            "zcodejwttoken": token,
            "oauth:active_provider": "zai",
            "oauth:zai:access_token": "enc:v1:broken",
        });
        let err = err_of(&account("BadV1 Account", bad_v1), home);
        assert!(err.contains("BadV1 Account"), "err was {err}");
        assert!(err.contains("oauth:zai:access_token"), "err was {err}");
    }

    #[test]
    fn missing_or_ambiguous_provider_and_missing_tokens_fail() {
        let home = Path::new(HOME);
        let token = jwt(json!({"user_id": "user-m"}));
        let cases = vec![
            (
                "NoJwt",
                json!({"oauth:active_provider":"zai", "oauth:zai:access_token":"x"}),
            ),
            (
                "ShortJwt",
                json!({"zcodejwttoken":"aaa.bbb", "oauth:active_provider":"zai", "oauth:zai:access_token":"x"}),
            ),
            (
                "AmbiguousProvider",
                json!({"zcodejwttoken": token, "oauth:zai:access_token":"x", "oauth:bigmodel:access_token":"y"}),
            ),
            (
                "ZaiNoAccess",
                json!({"zcodejwttoken": token, "oauth:active_provider":"zai"}),
            ),
            (
                "BizNoToken",
                json!({"zcodejwttoken": token, "oauth:active_provider":"bigmodel"}),
            ),
            (
                "CnNoLinked",
                json!({"zcodejwttoken": token, "oauth:active_provider":"zai_cn", "oauth:zai_cn:access_token":"x"}),
            ),
            (
                "BadProvider",
                json!({"zcodejwttoken": token, "oauth:active_provider":"other"}),
            ),
        ];
        for (name, creds) in cases {
            let err = err_of(&account(name, creds), home);
            assert!(err.contains(name), "{name} err was {err}");
        }
    }

    #[test]
    fn linked_profile_identity_mismatch_fails() {
        let home = Path::new(HOME);
        let token = jwt(json!({"user_id": "user-4"}));
        let profile_mismatch = json!({
            "zcodejwttoken": token,
            "oauth:active_provider": "zai",
            "oauth:zai:access_token": "x",
            "oauth:zai:user_info": "{\"user_id\":\"someone-else\"}",
        });
        let err = err_of(&account("ProfileMismatch", profile_mismatch), home);
        assert!(err.contains("ProfileMismatch"), "err was {err}");

        let linked_mismatch = json!({
            "zcodejwttoken": token,
            "oauth:active_provider": "zai_cn",
            "oauth:zai_cn:access_token": "x",
            "oauth:linked_bigmodel": "{\"userId\":\"someone-else\",\"customerId\":\"c\",\"accessToken\":\"a\"}",
        });
        let err = err_of(&account("LinkedMismatch", linked_mismatch), home);
        assert!(err.contains("LinkedMismatch"), "err was {err}");

        let biz_profile_mismatch = json!({
            "zcodejwttoken": token,
            "oauth:active_provider": "bigmodel",
            "oauth:bigmodel:access_token": "biz",
            "oauth:bigmodel:user_info": "{\"user_id\":\"someone-else\"}",
        });
        let err = err_of(&account("BizProfileMismatch", biz_profile_mismatch), home);
        assert!(err.contains("BizProfileMismatch"), "err was {err}");
    }

    #[test]
    fn token_and_device_field_limits_are_enforced() {
        let home = Path::new(HOME);
        let token = jwt(json!({"user_id": "user-l"}));
        let bad_newline = json!({
            "zcodejwttoken": token,
            "oauth:active_provider": "zai",
            "oauth:zai:access_token": "bad\nvalue",
        });
        let err = err_of(&account("BadNewline", bad_newline), home);
        assert!(err.contains("BadNewline"), "err was {err}");

        let bad_nul = json!({
            "zcodejwttoken": token,
            "oauth:active_provider": "zai",
            "oauth:zai:access_token": "bad\0value",
        });
        let err = err_of(&account("BadNul", bad_nul), home);
        assert!(err.contains("BadNul"), "err was {err}");

        let enc_prefix = json!({
            "zcodejwttoken": token,
            "oauth:active_provider": "zai",
            "oauth:zai:access_token": "enc:still-encrypted",
        });
        let err = err_of(&account("EncPrefix", enc_prefix), home);
        assert!(err.contains("EncPrefix"), "err was {err}");

        let too_long = json!({
            "zcodejwttoken": token,
            "oauth:active_provider": "zai",
            "oauth:zai:access_token": "x".repeat(128 * 1024 + 1),
        });
        let err = err_of(&account("TooLongToken", too_long), home);
        assert!(err.contains("TooLongToken"), "err was {err}");

        let long_name = "字".repeat(205);
        let creds = json!({
            "zcodejwttoken": token,
            "oauth:active_provider": "zai",
            "oauth:zai:access_token": "ok",
        });
        let mut acc = account(&long_name, creds.clone());
        let entry = entry_of(&acc, home);
        assert_eq!(entry["label"].as_str().unwrap().chars().count(), 200);

        acc.virtual_device_mid = Some("bad\nmid".into());
        assert_eq!(entry_of(&acc, home)["device_mid"], "");
        acc.virtual_device_mid = Some("x".repeat(513));
        assert_eq!(entry_of(&acc, home)["device_mid"], "");
        acc.virtual_device_mid = None;
        assert_eq!(entry_of(&acc, home)["device_mid"], "");
        acc.virtual_device_mid = Some("  good-mid  ".into());
        assert_eq!(entry_of(&acc, home)["device_mid"], "good-mid");
        let _ = creds;
    }

    #[test]
    fn export_envelope_is_transfer_v1_and_omits_customer_id() {
        let home = Path::new(HOME);
        let creds = json!({
            "zcodejwttoken": jwt(json!({"user_id": "user-e"})),
            "oauth:active_provider": "zai",
            "oauth:zai:access_token": "x",
        });
        let body = export_json(&[account("env acct", creds)], home).unwrap();
        assert!(
            body.starts_with("{\n  \"format\": \"zcode2api-accounts\""),
            "body was {body}"
        );
        let v: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(v["format"], "zcode2api-accounts");
        assert_eq!(v["version"], 1);
        let ts = v["exported_at"].as_str().unwrap();
        assert!(ts.ends_with('Z'));
        chrono::DateTime::parse_from_rfc3339(ts).expect("RFC3339 UTC");
        assert_eq!(v["accounts"].as_array().unwrap().len(), 1);
        let entry = &v["accounts"][0];
        assert!(entry.get("customer_id").is_none());
        assert_eq!(entry["family"], "zai");
        assert!(entry["tokens"].is_object());
        let _ = SecondsFormat::Secs;
    }

    #[test]
    fn batch_failure_leaves_existing_target_untouched() {
        let root = std::env::temp_dir().join(format!("zsw-z2a-batch-{}", Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        let target = root.join("out.json");
        fs::write(&target, "old\n").unwrap();
        let good = account(
            "Good Account",
            json!({
                "zcodejwttoken": jwt(json!({"user_id": "user-g"})),
                "oauth:active_provider": "zai",
                "oauth:zai:access_token": "ok",
            }),
        );
        let bad = account("Broken Account", json!({"oauth:active_provider": "zai"}));
        let err = export_to_path(&target, &[good, bad], Path::new(HOME)).unwrap_err();
        assert!(err.contains("Broken Account"), "err was {err}");
        assert_eq!(fs::read_to_string(&target).unwrap(), "old\n");
        let leftovers: Vec<_> = fs::read_dir(&root)
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().to_string())
            .filter(|n| n != "out.json")
            .collect();
        assert!(leftovers.is_empty(), "leftovers: {leftovers:?}");
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn export_to_path_overwrites_existing_target() {
        let root = std::env::temp_dir().join(format!("zsw-z2a-overwrite-{}", Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        let target = root.join("out.json");
        fs::write(&target, "old\n").unwrap();
        let acc = account(
            "Overwrite Account",
            json!({
                "zcodejwttoken": jwt(json!({"user_id": "user-o"})),
                "oauth:active_provider": "zai",
                "oauth:zai:access_token": "new-token",
            }),
        );
        export_to_path(&target, &[acc], Path::new(HOME)).unwrap();
        let saved: Value = serde_json::from_str(&fs::read_to_string(&target).unwrap()).unwrap();
        assert_eq!(saved["format"], "zcode2api-accounts");
        assert_eq!(saved["accounts"][0]["tokens"]["oauth_access"], "new-token");
        let leftovers: Vec<_> = fs::read_dir(&root)
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().to_string())
            .filter(|n| n != "out.json")
            .collect();
        assert!(leftovers.is_empty(), "leftovers: {leftovers:?}");
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn too_many_accounts_and_oversized_output_are_rejected() {
        let home = Path::new(HOME);
        let accounts: Vec<Account> = (0..10_001)
            .map(|i| account(&format!("a{i}"), json!({})))
            .collect();
        let err = export_json(&accounts, home).unwrap_err();
        assert!(err.contains("10000") || err.to_ascii_lowercase().contains("10000"), "err was {err}");
        assert!(ensure_export_size(MAX_EXPORT_BYTES).is_ok());
        let err = ensure_export_size(MAX_EXPORT_BYTES + 1).unwrap_err();
        assert!(err.contains("30") || err.to_ascii_lowercase().contains("30"), "err was {err}");
    }

    #[cfg(unix)]
    #[test]
    fn atomic_export_sets_private_permissions_on_unix() {
        use std::os::unix::fs::PermissionsExt;
        let root = std::env::temp_dir().join(format!("zsw-z2a-perm-{}", Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        let target = root.join("out.json");
        let acc = account(
            "Perm Account",
            json!({
                "zcodejwttoken": jwt(json!({"user_id": "user-p"})),
                "oauth:active_provider": "zai",
                "oauth:zai:access_token": "ok",
            }),
        );
        export_to_path(&target, &[acc], Path::new(HOME)).unwrap();
        let mode = fs::metadata(&target).unwrap().permissions().mode();
        assert_eq!(mode & 0o077, 0, "mode was {mode:o}");
        let _ = fs::remove_dir_all(root);
    }
}
