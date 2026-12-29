use super::http::{HttpError, HttpRequest, NotificationHttp};
use crate::notifications::{NotificationMessage, NotifyError, ProviderCredentials, QqTargetKind};
use serde_json::Value;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

const QQ_API_HOST: &str = "https://api.bot.qq.com";
const TOKEN_REFRESH_MARGIN_SECONDS: u64 = 60;

struct CachedToken {
    token: String,
    expires_at: u64,
    generation: u64,
}

pub struct QqTokenCache {
    tokens: Mutex<HashMap<String, CachedToken>>,
    generations: Mutex<HashMap<String, u64>>,
    now: Arc<dyn Fn() -> u64 + Send + Sync>,
}

impl Default for QqTokenCache {
    fn default() -> Self {
        Self::new()
    }
}

impl QqTokenCache {
    pub fn new() -> Self {
        Self::with_clock(|| {
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|duration| duration.as_secs())
                .unwrap_or(0)
        })
    }

    pub fn with_clock<F>(now: F) -> Self
    where
        F: Fn() -> u64 + Send + Sync + 'static,
    {
        Self {
            tokens: Mutex::new(HashMap::new()),
            generations: Mutex::new(HashMap::new()),
            now: Arc::new(now),
        }
    }

    pub fn invalidate(&self, app_id: &str) {
        self.tokens.lock().unwrap().remove(app_id);
        let mut generations = self.generations.lock().unwrap();
        let next = generations
            .get(app_id)
            .copied()
            .unwrap_or(0)
            .wrapping_add(1);
        generations.insert(app_id.to_string(), next);
    }

    pub fn clear(&self) {
        let mut tokens = self.tokens.lock().unwrap();
        let mut generations = self.generations.lock().unwrap();
        tokens.clear();
        for generation in generations.values_mut() {
            *generation = generation.wrapping_add(1);
        }
    }

    fn generation(&self, app_id: &str) -> u64 {
        self.generations
            .lock()
            .unwrap()
            .get(app_id)
            .copied()
            .unwrap_or(0)
    }

    fn cached(&self, app_id: &str) -> Option<String> {
        let now = (self.now)();
        let generation = self.generation(app_id);
        self.tokens.lock().unwrap().get(app_id).and_then(|cached| {
            (cached.generation == generation
                && cached.expires_at > now.saturating_add(TOKEN_REFRESH_MARGIN_SECONDS))
            .then(|| cached.token.clone())
        })
    }

    fn insert_if_current(&self, app_id: &str, token: String, expires_in: u64, generation: u64) {
        if self.generation(app_id) != generation {
            return;
        }
        self.tokens.lock().unwrap().insert(
            app_id.to_string(),
            CachedToken {
                token,
                expires_at: (self.now)().saturating_add(expires_in),
                generation,
            },
        );
    }
}

enum QqAttemptError {
    Token(NotifyError),
    Message(NotifyError),
}

pub fn send_qq(
    credentials: &ProviderCredentials,
    message: &NotificationMessage,
    transport: &dyn NotificationHttp,
    token_cache: &QqTokenCache,
) -> Result<(), NotifyError> {
    let ProviderCredentials::Qq { app_id, .. } = credentials else {
        return Err(NotifyError::InvalidConfig);
    };
    let first = send_once(credentials, message, transport, token_cache);
    if matches!(
        &first,
        Err(QqAttemptError::Message(NotifyError::ProviderRejected {
            code: Some(40011027),
        }))
    ) {
        token_cache.invalidate(app_id);
        return send_once(credentials, message, transport, token_cache).map_err(
            |error| match error {
                QqAttemptError::Token(error) | QqAttemptError::Message(error) => error,
            },
        );
    }
    first.map_err(|error| match error {
        QqAttemptError::Token(error) | QqAttemptError::Message(error) => error,
    })
}

fn send_once(
    credentials: &ProviderCredentials,
    message: &NotificationMessage,
    transport: &dyn NotificationHttp,
    token_cache: &QqTokenCache,
) -> Result<(), QqAttemptError> {
    let ProviderCredentials::Qq {
        app_id,
        app_secret,
        target_openid,
        target_kind,
    } = credentials
    else {
        return Err(QqAttemptError::Token(NotifyError::InvalidConfig));
    };
    validate_openid(target_openid).map_err(QqAttemptError::Token)?;
    let token =
        access_token(app_id, app_secret, transport, token_cache).map_err(QqAttemptError::Token)?;
    let path = match target_kind {
        QqTargetKind::C2c => format!("/v2/users/{target_openid}/messages"),
        QqTargetKind::Group => format!("/v2/groups/{target_openid}/messages"),
    };
    let request = HttpRequest {
        url: format!("{QQ_API_HOST}{path}"),
        headers: vec![
            ("Authorization".into(), format!("QQBot {token}")),
            ("Content-Type".into(), "application/json".into()),
        ],
        body: serde_json::json!({ "content": message.content, "msg_type": 0, "msg_seq": 1 }),
        timeout: std::time::Duration::from_secs(10),
    };
    let response = transport
        .post_json(&request)
        .map_err(map_http_error)
        .map_err(QqAttemptError::Message)?;
    if !(200..300).contains(&response.status) {
        return Err(QqAttemptError::Message(NotifyError::ProviderRejected {
            code: error_code(&response.body),
        }));
    }
    if let Some(code) = error_code(&response.body) {
        return Err(QqAttemptError::Message(NotifyError::ProviderRejected {
            code: Some(code),
        }));
    }
    Ok(())
}

fn access_token(
    app_id: &str,
    app_secret: &str,
    transport: &dyn NotificationHttp,
    cache: &QqTokenCache,
) -> Result<String, NotifyError> {
    if app_id.trim().is_empty() || app_secret.trim().is_empty() {
        return Err(NotifyError::InvalidConfig);
    }
    if let Some(token) = cache.cached(app_id) {
        return Ok(token);
    }
    let generation = cache.generation(app_id);
    let request = HttpRequest {
        url: format!("{QQ_API_HOST}/app/getAppAccessToken"),
        headers: vec![("Content-Type".into(), "application/json".into())],
        body: serde_json::json!({ "appId": app_id, "clientSecret": app_secret }),
        timeout: std::time::Duration::from_secs(10),
    };
    let response = transport.post_json(&request).map_err(map_http_error)?;
    if !(200..300).contains(&response.status) {
        return Err(NotifyError::ProviderRejected {
            code: error_code(&response.body),
        });
    }
    let token = response
        .body
        .get("access_token")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or(NotifyError::InvalidResponse)?;
    let expires_in = response
        .body
        .get("expires_in")
        .and_then(parse_u64)
        .ok_or(NotifyError::InvalidResponse)?;
    let token = token.to_string();
    cache.insert_if_current(app_id, token.clone(), expires_in, generation);
    Ok(token)
}

pub(super) fn validate_openid(value: &str) -> Result<(), NotifyError> {
    let valid = !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_');
    if valid {
        Ok(())
    } else {
        Err(NotifyError::InvalidConfig)
    }
}

fn parse_u64(value: &Value) -> Option<u64> {
    value.as_u64().or_else(|| value.as_str()?.parse().ok())
}

fn error_code(body: &Value) -> Option<i64> {
    body.get("err_code")
        .and_then(Value::as_i64)
        .or_else(|| body.get("err_code").and_then(Value::as_str)?.parse().ok())
}

fn map_http_error(error: HttpError) -> NotifyError {
    match error {
        HttpError::Transport => NotifyError::Transport,
        HttpError::InvalidResponse => NotifyError::InvalidResponse,
    }
}

#[cfg(test)]
mod tests {
    use super::{send_qq, QqTokenCache};
    use crate::notifications::http::{HttpError, HttpRequest, HttpResponse, NotificationHttp};
    use crate::notifications::{NotificationMessage, ProviderCredentials, QqTargetKind};
    use serde_json::{json, Value};
    use std::collections::VecDeque;
    use std::sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Mutex,
    };

    struct FakeHttp {
        responses: Mutex<VecDeque<Result<HttpResponse, HttpError>>>,
        requests: Mutex<Vec<HttpRequest>>,
        before_response: Option<Arc<dyn Fn(&HttpRequest) + Send + Sync>>,
    }

    impl FakeHttp {
        fn new(responses: Vec<Result<HttpResponse, HttpError>>) -> Self {
            Self {
                responses: Mutex::new(responses.into()),
                requests: Mutex::new(Vec::new()),
                before_response: None,
            }
        }

        fn with_hook(
            responses: Vec<Result<HttpResponse, HttpError>>,
            hook: Arc<dyn Fn(&HttpRequest) + Send + Sync>,
        ) -> Self {
            Self {
                before_response: Some(hook),
                ..Self::new(responses)
            }
        }
    }

    impl NotificationHttp for FakeHttp {
        fn post_json(&self, request: &HttpRequest) -> Result<HttpResponse, HttpError> {
            self.requests.lock().unwrap().push(request.clone());
            if let Some(hook) = &self.before_response {
                hook(request);
            }
            self.responses.lock().unwrap().pop_front().unwrap()
        }
    }

    fn token(value: &str, expires_in: Value) -> Result<HttpResponse, HttpError> {
        Ok(HttpResponse {
            status: 200,
            body: json!({ "access_token": value, "expires_in": expires_in }),
        })
    }

    fn success() -> Result<HttpResponse, HttpError> {
        Ok(HttpResponse {
            status: 200,
            body: json!({ "id": "message-id" }),
        })
    }

    fn qq(kind: QqTargetKind, secret: &str) -> ProviderCredentials {
        ProviderCredentials::Qq {
            app_id: "app-id".into(),
            app_secret: secret.into(),
            target_openid: "target-openid".into(),
            target_kind: kind,
        }
    }

    fn message() -> NotificationMessage {
        NotificationMessage {
            title: "ZCode 领取成功".into(),
            content: "已领取套餐".into(),
        }
    }

    fn clock(value: Arc<AtomicU64>) -> QqTokenCache {
        QqTokenCache::with_clock({
            let value = value.clone();
            move || value.load(Ordering::SeqCst)
        })
    }

    #[test]
    fn qq_cache_clear_invalidates_every_cached_token() {
        let cache = QqTokenCache::new();
        let http = FakeHttp::new(vec![
            token("old-token", 7200.into()),
            success(),
            token("new-token", 7200.into()),
            success(),
        ]);
        send_qq(&qq(QqTargetKind::C2c, "secret"), &message(), &http, &cache).unwrap();
        cache.clear();
        send_qq(&qq(QqTargetKind::C2c, "secret"), &message(), &http, &cache).unwrap();

        let requests = http.requests.lock().unwrap();
        assert_eq!(requests.len(), 4);
        assert_eq!(
            requests[2].url,
            "https://api.bot.qq.com/app/getAppAccessToken"
        );
    }

    #[test]
    fn qq_rejects_unsafe_or_empty_openid() {
        for invalid in ["", "   ", "../x?y=1", "a/b", "with space"] {
            let cache = QqTokenCache::new();
            let http = FakeHttp::new(vec![token("token", 7200.into()), success()]);
            let mut credentials = qq(QqTargetKind::C2c, "secret");
            if let ProviderCredentials::Qq { target_openid, .. } = &mut credentials {
                *target_openid = invalid.to_string();
            }
            let error = send_qq(&credentials, &message(), &http, &cache).unwrap_err();
            assert!(matches!(
                error,
                crate::notifications::NotifyError::InvalidConfig
            ));
            assert!(http.requests.lock().unwrap().is_empty());
        }
    }

    #[test]
    fn qq_fetches_and_reuses_token_until_60_seconds_before_expiry() {
        let now = Arc::new(AtomicU64::new(1_000));
        let cache = clock(now.clone());
        let http = FakeHttp::new(vec![
            token("token-1", json!(120)),
            success(),
            success(),
            token("token-2", json!(120)),
            success(),
        ]);

        send_qq(&qq(QqTargetKind::C2c, "secret"), &message(), &http, &cache).unwrap();
        now.store(1_050, Ordering::SeqCst);
        send_qq(&qq(QqTargetKind::C2c, "secret"), &message(), &http, &cache).unwrap();
        now.store(1_061, Ordering::SeqCst);
        send_qq(&qq(QqTargetKind::C2c, "secret"), &message(), &http, &cache).unwrap();

        let requests = http.requests.lock().unwrap();
        assert_eq!(requests.len(), 5);
        assert_eq!(
            requests[0].url,
            "https://api.bot.qq.com/app/getAppAccessToken"
        );
        assert_eq!(
            requests[3].url,
            "https://api.bot.qq.com/app/getAppAccessToken"
        );
    }

    #[test]
    fn qq_uses_user_or_group_openid_route_and_plain_text_payload() {
        let cache = QqTokenCache::new();
        let http = FakeHttp::new(vec![
            token("token", "7200".into()),
            success(),
            token("token", 7200.into()),
            success(),
        ]);

        send_qq(&qq(QqTargetKind::C2c, "secret"), &message(), &http, &cache).unwrap();
        cache.invalidate("app-id");
        let mut group = qq(QqTargetKind::Group, "secret");
        if let ProviderCredentials::Qq { target_openid, .. } = &mut group {
            *target_openid = "group-openid".into();
        }
        send_qq(&group, &message(), &http, &cache).unwrap();

        let requests = http.requests.lock().unwrap();
        assert_eq!(
            requests[1].url,
            "https://api.bot.qq.com/v2/users/target-openid/messages"
        );
        assert_eq!(
            requests[3].url,
            "https://api.bot.qq.com/v2/groups/group-openid/messages"
        );
        assert_eq!(requests[1].body["msg_type"], 0);
        assert_eq!(requests[1].body["content"], "已领取套餐");
        assert_eq!(requests[1].body.get("msg_id"), None);
    }

    #[test]
    fn qq_refreshes_and_resends_once_only_for_40011027() {
        let cache = QqTokenCache::new();
        let http = FakeHttp::new(vec![
            token("old-token", 7200.into()),
            Ok(HttpResponse {
                status: 401,
                body: json!({ "err_code": 40011027, "message": "expired" }),
            }),
            token("new-token", 7200.into()),
            success(),
        ]);

        send_qq(&qq(QqTargetKind::C2c, "secret"), &message(), &http, &cache).unwrap();
        let requests = http.requests.lock().unwrap();
        assert_eq!(requests.len(), 4);
        assert_eq!(requests[1].headers[0].1, "QQBot old-token");
        assert_eq!(requests[3].headers[0].1, "QQBot new-token");
    }

    #[test]
    fn qq_does_not_retry_other_http_or_business_errors() {
        for response in [
            Ok(HttpResponse {
                status: 401,
                body: json!({ "err_code": 40012001 }),
            }),
            Ok(HttpResponse {
                status: 403,
                body: json!({}),
            }),
            Ok(HttpResponse {
                status: 429,
                body: json!({ "err_code": 40034100 }),
            }),
            Err(HttpError::Transport),
        ] {
            let cache = QqTokenCache::new();
            let http = FakeHttp::new(vec![token("token", 7200.into()), response]);
            let result = send_qq(&qq(QqTargetKind::C2c, "secret"), &message(), &http, &cache);
            assert!(result.is_err());
            assert_eq!(http.requests.lock().unwrap().len(), 2);
        }
    }

    #[test]
    fn qq_configuration_change_invalidates_old_token_cache() {
        let cache = QqTokenCache::new();
        let http = FakeHttp::new(vec![
            token("old-token", 7200.into()),
            success(),
            token("new-token", 7200.into()),
            success(),
        ]);
        send_qq(
            &qq(QqTargetKind::C2c, "old-secret"),
            &message(),
            &http,
            &cache,
        )
        .unwrap();
        cache.invalidate("app-id");
        send_qq(
            &qq(QqTargetKind::C2c, "new-secret"),
            &message(),
            &http,
            &cache,
        )
        .unwrap();

        let requests = http.requests.lock().unwrap();
        assert_eq!(requests[2].body["clientSecret"], "new-secret");
    }

    #[test]
    fn late_token_response_cannot_refill_invalidated_cache() {
        let cache = Arc::new(QqTokenCache::new());
        let invalidated = Arc::new(AtomicBool::new(false));
        let hook = {
            let cache = cache.clone();
            let invalidated = invalidated.clone();
            Arc::new(move |request: &HttpRequest| {
                if request.url.ends_with("getAppAccessToken")
                    && !invalidated.swap(true, Ordering::SeqCst)
                {
                    cache.invalidate("app-id");
                }
            })
        };
        let http = FakeHttp::with_hook(
            vec![
                token("late-token", 7200.into()),
                success(),
                token("fresh-token", 7200.into()),
                success(),
            ],
            hook,
        );

        send_qq(&qq(QqTargetKind::C2c, "secret"), &message(), &http, &cache).unwrap();
        send_qq(&qq(QqTargetKind::C2c, "secret"), &message(), &http, &cache).unwrap();

        assert_eq!(http.requests.lock().unwrap()[2].body["appId"], "app-id");
        assert_eq!(
            http.requests.lock().unwrap()[2].body["clientSecret"],
            "secret"
        );
        assert_eq!(http.requests.lock().unwrap().len(), 4);
    }
}
