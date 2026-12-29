use super::http::{HttpError, HttpRequest, NotificationHttp};
use crate::notifications::{NotificationMessage, NotifyError, ProviderCredentials};
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use hmac::{Hmac, Mac};
use serde_json::{json, Value};
use sha2::Sha256;
use std::time::{SystemTime, UNIX_EPOCH};
use url::Url;

const DINGTALK_HOST: &str = "oapi.dingtalk.com";
const SECURITY_KEYWORD: &str = "ZCode";

pub fn send_dingtalk(
    credentials: &ProviderCredentials,
    message: &NotificationMessage,
    transport: &dyn NotificationHttp,
) -> Result<(), NotifyError> {
    let timestamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| NotifyError::Transport)?
        .as_millis() as u64;
    send_dingtalk_at(credentials, message, transport, timestamp)
}

pub(super) fn send_dingtalk_at(
    credentials: &ProviderCredentials,
    message: &NotificationMessage,
    transport: &dyn NotificationHttp,
    timestamp: u64,
) -> Result<(), NotifyError> {
    let ProviderCredentials::DingTalk {
        webhook_url,
        sign_secret,
    } = credentials
    else {
        return Err(NotifyError::InvalidConfig);
    };
    let mut url = validate_webhook(webhook_url)?;
    if let Some(secret) = sign_secret.as_deref().filter(|value| !value.is_empty()) {
        let sign = signature(timestamp, secret)?;
        url.query_pairs_mut()
            .append_pair("timestamp", &timestamp.to_string())
            .append_pair("sign", &sign);
    }

    let request = HttpRequest {
        url: url.into(),
        headers: vec![("Content-Type".into(), "application/json".into())],
        body: json!({
            "msgtype": "text",
            "text": { "content": format!("{} [{}]\n{}", message.title, SECURITY_KEYWORD, message.content) }
        }),
        timeout: std::time::Duration::from_secs(10),
    };
    let response = transport.post_json(&request).map_err(map_http_error)?;
    if !(200..300).contains(&response.status) {
        return Err(NotifyError::ProviderRejected {
            code: response_code(&response.body),
        });
    }
    let code = response_code(&response.body).ok_or(NotifyError::InvalidResponse)?;
    if code != 0 {
        return Err(NotifyError::ProviderRejected { code: Some(code) });
    }
    Ok(())
}

pub(super) fn validate_webhook(value: &str) -> Result<Url, NotifyError> {
    let url = Url::parse(value).map_err(|_| NotifyError::InvalidConfig)?;
    let token = url
        .query_pairs()
        .find(|(key, _)| key == "access_token")
        .map(|(_, value)| value);
    if url.scheme() != "https"
        || url.host_str() != Some(DINGTALK_HOST)
        || url.port().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.path() != "/robot/send"
        || url.fragment().is_some()
        || token.as_deref().is_none_or(str::is_empty)
        || url
            .query_pairs()
            .any(|(key, _)| key == "timestamp" || key == "sign")
    {
        return Err(NotifyError::InvalidConfig);
    }
    Ok(url)
}

fn signature(timestamp: u64, secret: &str) -> Result<String, NotifyError> {
    let text = format!("{timestamp}\n{secret}");
    let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes())
        .map_err(|_| NotifyError::InvalidConfig)?;
    mac.update(text.as_bytes());
    Ok(STANDARD.encode(mac.finalize().into_bytes()))
}

fn response_code(body: &Value) -> Option<i64> {
    body.get("errcode").and_then(Value::as_i64)
}

fn map_http_error(error: HttpError) -> NotifyError {
    match error {
        HttpError::Transport => NotifyError::Transport,
        HttpError::InvalidResponse => NotifyError::InvalidResponse,
    }
}

#[cfg(test)]
mod tests {
    use super::send_dingtalk_at;
    use crate::notifications::http::{HttpError, HttpRequest, HttpResponse, NotificationHttp};
    use crate::notifications::{NotificationMessage, NotifyError, ProviderCredentials};
    use serde_json::json;
    use std::sync::Mutex;
    use std::time::Duration;

    struct FakeHttp {
        response: HttpResponse,
        request: Mutex<Option<HttpRequest>>,
    }

    impl FakeHttp {
        fn new(response: HttpResponse) -> Self {
            Self {
                response,
                request: Mutex::new(None),
            }
        }
    }

    impl NotificationHttp for FakeHttp {
        fn post_json(&self, request: &HttpRequest) -> Result<HttpResponse, HttpError> {
            *self.request.lock().unwrap() = Some(request.clone());
            Ok(self.response.clone())
        }
    }

    fn credentials(webhook_url: &str, sign_secret: Option<&str>) -> ProviderCredentials {
        ProviderCredentials::DingTalk {
            webhook_url: webhook_url.to_string(),
            sign_secret: sign_secret.map(str::to_string),
        }
    }

    fn success_http() -> FakeHttp {
        FakeHttp::new(HttpResponse {
            status: 200,
            body: json!({ "errcode": 0 }),
        })
    }

    fn message() -> NotificationMessage {
        NotificationMessage {
            title: "领取成功".into(),
            content: "ZCODE WEEKEND BUILD".into(),
        }
    }

    #[test]
    fn dingtalk_signature_uses_timestamp_secret_hmac_sha256_and_urlencoding() {
        let http = success_http();
        send_dingtalk_at(
            &credentials(
                "https://oapi.dingtalk.com/robot/send?access_token=fake",
                Some("SEC_TEST"),
            ),
            &message(),
            &http,
            1_700_000_000_000,
        )
        .unwrap();

        let request = http.request.lock().unwrap().clone().unwrap();
        let url = url::Url::parse(&request.url).unwrap();
        let query = url
            .query_pairs()
            .collect::<std::collections::HashMap<_, _>>();
        assert_eq!(
            query.get("timestamp").map(|v| v.as_ref()),
            Some("1700000000000")
        );
        assert_eq!(
            query.get("sign").map(|v| v.as_ref()),
            Some(concat!(
                "nDuu", "eLAb", "Jv77", "WSGC", "xFI4", "ASSW", "34Vb", "6OrK", "Sok0", "3rlq",
                "dD0="
            ))
        );
        assert_eq!(request.timeout, Duration::from_secs(10));
    }

    #[test]
    fn dingtalk_rejects_non_https_or_non_official_webhook_host() {
        let invalid = [
            "http://oapi.dingtalk.com/robot/send?access_token=x",
            "https://evil.example/robot/send?access_token=x",
            "https://user@oapi.dingtalk.com/robot/send?access_token=x",
            "https://oapi.dingtalk.com/robot/send?access_token=x#fragment",
        ];
        for webhook in invalid {
            let http = success_http();
            let error = send_dingtalk_at(
                &credentials(webhook, None),
                &message(),
                &http,
                1_700_000_000_000,
            )
            .unwrap_err();
            assert!(matches!(error, NotifyError::InvalidConfig));
            assert!(http.request.lock().unwrap().is_none());
        }
    }

    #[test]
    fn dingtalk_business_error_is_not_success() {
        let http = FakeHttp::new(HttpResponse {
            status: 200,
            body: json!({ "errcode": 310000, "errmsg": "failed" }),
        });
        let error = send_dingtalk_at(
            &credentials(
                "https://oapi.dingtalk.com/robot/send?access_token=fake",
                None,
            ),
            &message(),
            &http,
            1_700_000_000_000,
        )
        .unwrap_err();
        assert!(matches!(error, NotifyError::ProviderRejected { .. }));
        assert!(!error.to_string().contains("access_token"));
    }

    #[test]
    fn dingtalk_text_includes_fixed_security_keyword() {
        let http = success_http();
        send_dingtalk_at(
            &credentials(
                "https://oapi.dingtalk.com/robot/send?access_token=fake",
                None,
            ),
            &message(),
            &http,
            1_700_000_000_000,
        )
        .unwrap();

        let request = http.request.lock().unwrap().clone().unwrap();
        assert!(request.body["text"]["content"]
            .as_str()
            .unwrap()
            .contains("ZCode"));
    }
}
