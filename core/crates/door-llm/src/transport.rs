use crate::anthropic::{self, AnthropicSseParser};
use crate::openai_completions::{self, CompletionsSseParser};
use crate::openai_responses::{self, ResponsesSseParser};
use crate::util::{extract_error_message, parse_sse_byte_stream};
use async_trait::async_trait;
use door_proto::{
    DoorError, DoorResult, LlmEventStream, LlmRequest, LlmTransport, WireProtocol,
};
use reqwest::header::{HeaderMap, RETRY_AFTER};
use reqwest::{Client, Response, StatusCode};
use serde_json::Value;
use std::time::Duration;
use tokio_util::sync::CancellationToken;

/// Configuration for `HttpTransport` timeouts and retry behavior.
#[derive(Debug, Clone)]
pub struct HttpTransportConfig {
    pub connect_timeout: Duration,
    pub max_retries: usize,
    pub initial_backoff: Duration,
    pub max_backoff: Duration,
}

impl Default for HttpTransportConfig {
    fn default() -> Self {
        Self {
            connect_timeout: Duration::from_secs(15),
            max_retries: 2,
            initial_backoff: Duration::from_millis(250),
            max_backoff: Duration::from_secs(4),
        }
    }
}

/// Shared reqwest-based transport implementing Anthropic Messages, OpenAI Responses,
/// and OpenAI Chat Completions streaming over SSE.
#[derive(Debug, Clone)]
pub struct HttpTransport {
    client: Client,
    config: HttpTransportConfig,
}

impl Default for HttpTransport {
    fn default() -> Self {
        Self::new()
    }
}

impl HttpTransport {
    /// Creates an `HttpTransport` with default configuration and a shared `reqwest::Client`.
    pub fn new() -> Self {
        Self::with_config(HttpTransportConfig::default())
    }

    /// Creates an `HttpTransport` with the given configuration.
    pub fn with_config(config: HttpTransportConfig) -> Self {
        let client = Client::builder()
            .user_agent(concat!("door/", env!("CARGO_PKG_VERSION")))
            .connect_timeout(config.connect_timeout)
            .build()
            .unwrap_or_else(|_| Client::new());
        Self { client, config }
    }

    /// Creates an `HttpTransport` wrapping an existing `reqwest::Client`.
    pub fn with_client(client: Client) -> Self {
        Self::with_client_and_config(client, HttpTransportConfig::default())
    }

    /// Creates an `HttpTransport` wrapping an existing `reqwest::Client` and config.
    pub fn with_client_and_config(client: Client, config: HttpTransportConfig) -> Self {
        Self { client, config }
    }

    /// Returns a reference to the underlying shared HTTP client.
    pub fn client(&self) -> &Client {
        &self.client
    }

    async fn send_with_retry(
        &self,
        provider: &str,
        url: &str,
        headers: &HeaderMap,
        body: &Value,
        cancel: &CancellationToken,
    ) -> DoorResult<Response> {
        let mut attempt = 0usize;

        loop {
            if cancel.is_cancelled() {
                return Err(DoorError::Aborted);
            }

            let req = self.client.post(url).headers(headers.clone()).json(body);
            let send_res = tokio::select! {
                biased;
                _ = cancel.cancelled() => return Err(DoorError::Aborted),
                res = req.send() => res,
            };

            let (delay, status_code, transport_err) = match send_res {
                Ok(resp) => {
                    let status = resp.status();
                    if status.is_success() {
                        return Ok(resp);
                    }
                    if is_retryable_status(status) && attempt < self.config.max_retries {
                        (retry_delay(&self.config, attempt, resp.headers()), Some(status.as_u16()), None)
                    } else {
                        let body_text = tokio::select! {
                            biased;
                            _ = cancel.cancelled() => return Err(DoorError::Aborted),
                            text = resp.text() => text.unwrap_or_default(),
                        };
                        return Err(DoorError::Llm {
                            provider: provider.to_string(),
                            status: Some(status.as_u16()),
                            message: extract_error_message(&body_text),
                        });
                    }
                }
                Err(err) => {
                    let retryable = err.is_connect() || err.is_timeout() || err.is_request();
                    if retryable && attempt < self.config.max_retries {
                        (retry_delay(&self.config, attempt, &HeaderMap::new()), None, Some(err))
                    } else {
                        return Err(DoorError::Llm {
                            provider: provider.to_string(),
                            status: err.status().map(|s| s.as_u16()),
                            message: err.to_string(),
                        });
                    }
                }
            };

            attempt += 1;
            if let Some(status) = status_code {
                tracing::warn!(
                    provider = provider,
                    status = status,
                    attempt = attempt,
                    delay_ms = delay.as_millis() as u64,
                    "transient LLM HTTP status, retrying before stream start"
                );
            } else if let Some(err) = transport_err {
                tracing::warn!(
                    provider = provider,
                    attempt = attempt,
                    delay_ms = delay.as_millis() as u64,
                    error = %err,
                    "transient LLM HTTP transport error, retrying before stream start"
                );
            }
            if sleep_or_cancel(delay, cancel).await {
                return Err(DoorError::Aborted);
            }
        }
    }
}

/// Returns true for transient HTTP status codes safe to retry before streaming starts.
pub fn is_retryable_status(status: StatusCode) -> bool {
    matches!(
        status,
        StatusCode::TOO_MANY_REQUESTS
            | StatusCode::BAD_GATEWAY
            | StatusCode::SERVICE_UNAVAILABLE
            | StatusCode::GATEWAY_TIMEOUT
    )
}

fn retry_delay(config: &HttpTransportConfig, attempt: usize, headers: &HeaderMap) -> Duration {
    if let Some(secs) = headers
        .get(RETRY_AFTER)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<u64>().ok())
    {
        return Duration::from_secs(secs.min(30));
    }

    let factor = 1u32.checked_shl(attempt.min(10) as u32).unwrap_or(u32::MAX);
    config
        .initial_backoff
        .saturating_mul(factor)
        .min(config.max_backoff)
}

async fn sleep_or_cancel(delay: Duration, cancel: &CancellationToken) -> bool {
    tokio::select! {
        biased;
        _ = cancel.cancelled() => true,
        _ = tokio::time::sleep(delay) => false,
    }
}

#[async_trait]
impl LlmTransport for HttpTransport {
    async fn stream(
        &self,
        request: LlmRequest,
        cancel: CancellationToken,
    ) -> DoorResult<LlmEventStream> {
        if cancel.is_cancelled() {
            return Err(DoorError::Aborted);
        }

        let (url, headers, body) = match request.protocol {
            WireProtocol::AnthropicMessages => (
                anthropic::endpoint(&request.base_url),
                anthropic::build_headers(&request)?,
                anthropic::build_request_body(&request),
            ),
            WireProtocol::OpenaiResponses => (
                openai_responses::endpoint(&request.base_url),
                openai_responses::build_headers(&request)?,
                openai_responses::build_request_body(&request),
            ),
            WireProtocol::OpenaiCompletions => (
                openai_completions::endpoint(&request.base_url),
                openai_completions::build_headers(&request)?,
                openai_completions::build_request_body(&request),
            ),
        };

        let response = self
            .send_with_retry(&request.provider, &url, &headers, &body, &cancel)
            .await?;

        let provider = request.provider.clone();
        let bytes_stream = response.bytes_stream();
        Ok(match request.protocol {
            WireProtocol::AnthropicMessages => parse_sse_byte_stream(
                bytes_stream,
                AnthropicSseParser::new(provider.clone()),
                provider,
                cancel,
            ),
            WireProtocol::OpenaiResponses => parse_sse_byte_stream(
                bytes_stream,
                ResponsesSseParser::new(provider.clone()),
                provider,
                cancel,
            ),
            WireProtocol::OpenaiCompletions => parse_sse_byte_stream(
                bytes_stream,
                CompletionsSseParser::new(provider.clone()),
                provider,
                cancel,
            ),
        })
    }
}
