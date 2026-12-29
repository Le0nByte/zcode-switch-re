use serde_json::Value;
use std::time::Duration;

#[derive(Clone)]
pub struct HttpRequest {
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub body: Value,
    pub timeout: Duration,
}

#[derive(Clone)]
pub struct HttpResponse {
    pub status: u16,
    pub body: Value,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HttpError {
    Transport,
    InvalidResponse,
}

pub trait NotificationHttp: Send + Sync {
    fn post_json(&self, request: &HttpRequest) -> Result<HttpResponse, HttpError>;
}

pub struct UreqHttp;

impl NotificationHttp for UreqHttp {
    fn post_json(&self, request: &HttpRequest) -> Result<HttpResponse, HttpError> {
        let agent = ureq::AgentBuilder::new()
            .timeout(request.timeout)
            .redirects(0)
            .https_only(true)
            .build();
        let mut call = agent.post(&request.url);
        for (name, value) in &request.headers {
            call = call.set(name, value);
        }

        let response = match call.send_json(request.body.clone()) {
            Ok(response) => response,
            Err(ureq::Error::Status(_, response)) => response,
            Err(ureq::Error::Transport(_)) => return Err(HttpError::Transport),
        };
        let status = response.status();
        let body = match response.into_json::<Value>() {
            Ok(body) => body,
            Err(_) if !(200..300).contains(&status) => Value::Null,
            Err(_) => return Err(HttpError::InvalidResponse),
        };
        Ok(HttpResponse { status, body })
    }
}
