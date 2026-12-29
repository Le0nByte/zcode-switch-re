use super::http::{HttpError, HttpRequest, NotificationHttp};
use crate::notifications::{NotificationMessage, NotifyError, ProviderCredentials};
use serde_json::json;
use serde_json::Value;
use std::time::Duration;

const PUSHPLUS_ENDPOINT: &str = "https://www.pushplus.plus/send";

pub fn send_pushplus(
    credentials: &ProviderCredentials,
    message: &NotificationMessage,
    transport: &dyn NotificationHttp,
) -> Result<(), NotifyError> {
    let ProviderCredentials::PushPlus { token } = credentials else {
        return Err(NotifyError::InvalidConfig);
    };
    if token.trim().is_empty() {
        return Err(NotifyError::InvalidConfig);
    }
    let request = HttpRequest {
        url: PUSHPLUS_ENDPOINT.to_string(),
        headers: vec![("Content-Type".into(), "application/json".into())],
        body: json!({
            "token": token,
            "title": message.title,
            "content": message.content,
            "channel": "wechat",
            "template": "txt"
        }),
        timeout: Duration::from_secs(10),
    };
    let response = transport.post_json(&request).map_err(map_http_error)?;
    let code = response_code(&response.body).ok_or(NotifyError::InvalidResponse)?;
    if !(200..300).contains(&response.status) || code != 200 {
        return Err(NotifyError::ProviderRejected { code: Some(code) });
    }
    Ok(())
}

fn response_code(body: &Value) -> Option<i64> {
    body.get("code")
        .and_then(Value::as_i64)
        .or_else(|| body.get("code").and_then(Value::as_str)?.parse().ok())
}

fn map_http_error(error: HttpError) -> NotifyError {
    match error {
        HttpError::Transport => NotifyError::Transport,
        HttpError::InvalidResponse => NotifyError::InvalidResponse,
    }
}

#[cfg(test)]
mod tests {
    use super::send_pushplus;
    use crate::notifications::http::{HttpError, HttpRequest, HttpResponse, NotificationHttp};
    use crate::notifications::{NotificationMessage, NotifyError, ProviderCredentials};
    use serde_json::json;
    use std::sync::Mutex;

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

    fn credentials() -> ProviderCredentials {
        ProviderCredentials::PushPlus {
            token: "push-secret".into(),
        }
    }

    fn message() -> NotificationMessage {
        NotificationMessage {
            title: "ZCode 领取成功".into(),
            content: "已领取套餐".into(),
        }
    }

    #[test]
    fn pushplus_posts_token_in_json_not_url() {
        let http = FakeHttp::new(HttpResponse {
            status: 200,
            body: json!({ "code": 200 }),
        });
        send_pushplus(&credentials(), &message(), &http).unwrap();

        let request = http.request.lock().unwrap().clone().unwrap();
        assert_eq!(request.url, "https://www.pushplus.plus/send");
        assert_eq!(request.body["token"], "push-secret");
        assert_eq!(request.body["channel"], "wechat");
        assert!(!request.url.contains("push-secret"));
    }

    #[test]
    fn pushplus_non_200_application_code_is_error() {
        let http = FakeHttp::new(HttpResponse {
            status: 200,
            body: json!({ "code": 903, "msg": "invalid token" }),
        });
        let error = send_pushplus(&credentials(), &message(), &http).unwrap_err();
        assert!(matches!(error, NotifyError::ProviderRejected { .. }));
        assert!(!error.to_string().contains("push-secret"));
    }
}
