use base64::Engine;
use base64::engine::general_purpose::{STANDARD as B64_STD, URL_SAFE_NO_PAD as B64_URL};
use door_proto::{DoorError, DoorResult, PushPayload, PushSubscription, PushSubscriptionKeys};
use door_store::DoorStore;
use reqwest::StatusCode;
use sha2::{Digest, Sha256};
use std::io::Read;
use std::net::IpAddr;
use std::time::Duration;
use tracing::{debug, info, warn};
use uuid::Uuid;
use web_push::{
    ContentEncoding, PartialVapidSignatureBuilder, SubscriptionInfo, VapidSignatureBuilder,
    WebPushMessageBuilder,
};

pub const KV_VAPID_PRIVATE_PEM: &str = "vapid_private_pem";
pub const KV_VAPID_PUBLIC_KEY: &str = "vapid_public_key";

const PUSH_TTL_SECONDS: u32 = 300;
const PUSH_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_ENDPOINT_LEN: usize = 2048;
const MAX_PAYLOAD_BYTES: usize = 3000;

/// Summary of a Web Push broadcast attempt.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PushSendReport {
    pub attempted: usize,
    pub delivered: usize,
    pub removed_stale: usize,
    pub failed: usize,
}

/// Manages VAPID keys, push subscriptions, and RFC 8291 encrypted delivery via `reqwest`.
pub struct PushService {
    store: DoorStore,
    subject: String,
    vapid_public_key: String,
    vapid_builder: PartialVapidSignatureBuilder,
    client: reqwest::Client,
    allow_insecure_local_endpoints: bool,
}

impl std::fmt::Debug for PushService {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PushService")
            .field("subject", &self.subject)
            .field("vapid_public_key", &self.vapid_public_key)
            .finish_non_exhaustive()
    }
}

impl PushService {
    /// Initializes `PushService`, loading the VAPID keypair from `store` (`kv_state`)
    /// or generating and persisting a fresh P-256 keypair on first run.
    pub fn new(store: DoorStore, subject: impl Into<String>) -> DoorResult<Self> {
        Self::new_with_options(store, subject.into(), false)
    }

    #[cfg(test)]
    pub(crate) fn new_for_test(store: DoorStore, subject: impl Into<String>) -> DoorResult<Self> {
        Self::new_with_options(store, subject.into(), true)
    }

    fn new_with_options(
        store: DoorStore,
        subject: String,
        allow_insecure_local_endpoints: bool,
    ) -> DoorResult<Self> {
        let (vapid_builder, vapid_public_key) = load_or_generate_vapid(&store)?;
        let client = reqwest::Client::builder()
            .timeout(PUSH_TIMEOUT)
            .build()
            .map_err(|e| DoorError::Internal(format!("failed to build push HTTP client: {e}")))?;

        Ok(Self {
            store,
            subject,
            vapid_public_key,
            vapid_builder,
            client,
            allow_insecure_local_endpoints,
        })
    }

    /// URL-safe base64 (no padding) uncompressed P-256 VAPID application server public key.
    pub fn public_key(&self) -> &str {
        &self.vapid_public_key
    }

    /// Validates, normalizes, and persists a browser `PushSubscription`.
    pub async fn subscribe(&self, sub: PushSubscription) -> DoorResult<()> {
        let normalized = validate_subscription(sub, self.allow_insecure_local_endpoints)?;
        self.store.upsert_push_subscription_async(normalized).await
    }

    /// Removes a persisted `PushSubscription` by endpoint URL.
    pub async fn unsubscribe(&self, endpoint: &str) -> DoorResult<bool> {
        let trimmed = endpoint.trim();
        if trimmed.is_empty() || trimmed.len() > MAX_ENDPOINT_LEN {
            return Err(DoorError::InvalidArgument(
                "invalid push subscription endpoint".to_string(),
            ));
        }
        self.store
            .delete_push_subscription_async(trimmed.to_string())
            .await
    }

    /// Lists all persisted push subscriptions.
    pub async fn list_subscriptions(&self) -> DoorResult<Vec<PushSubscription>> {
        self.store.list_push_subscriptions_async().await
    }

    /// Encrypts `payload` with AES128GCM + VAPID JWT and dispatches it to all registered endpoints.
    /// Subscriptions returning HTTP 404 or 410 (Gone) are automatically deleted from `DoorStore`.
    pub async fn send_notification(&self, payload: &PushPayload) -> DoorResult<PushSendReport> {
        let subscriptions = self.store.list_push_subscriptions_async().await?;
        let mut report = PushSendReport::default();
        if subscriptions.is_empty() {
            return Ok(report);
        }

        let payload_bytes = serialize_push_payload(payload)?;

        for sub in subscriptions {
            report.attempted += 1;
            match self.send_single(&sub, &payload_bytes).await {
                Ok(SendOutcome::Delivered) => {
                    report.delivered += 1;
                }
                Ok(SendOutcome::Gone(status)) => {
                    report.removed_stale += 1;
                    info!(
                        endpoint = %sub.endpoint,
                        status = status.as_u16(),
                        "removing expired web push subscription"
                    );
                    if let Err(err) = self
                        .store
                        .delete_push_subscription_async(sub.endpoint.clone())
                        .await
                    {
                        warn!(
                            endpoint = %sub.endpoint,
                            error = %err,
                            "failed to delete expired push subscription"
                        );
                    }
                }
                Err(err) => {
                    report.failed += 1;
                    warn!(
                        endpoint = %sub.endpoint,
                        error = %err,
                        "web push delivery failed"
                    );
                }
            }
        }

        Ok(report)
    }

    async fn send_single(
        &self,
        sub: &PushSubscription,
        payload_bytes: &[u8],
    ) -> DoorResult<SendOutcome> {
        let sub_info = SubscriptionInfo::new(
            sub.endpoint.as_str(),
            sub.keys.p256dh.as_str(),
            sub.keys.auth.as_str(),
        );

        let mut sig_builder = self.vapid_builder.clone().add_sub_info(&sub_info);
        if !self.subject.trim().is_empty() {
            sig_builder.add_claim("sub", self.subject.as_str());
        }
        let vapid_sig = sig_builder
            .build()
            .map_err(|e| DoorError::Internal(format!("vapid signature error: {e}")))?;

        let mut msg_builder = WebPushMessageBuilder::new(&sub_info);
        msg_builder.set_ttl(PUSH_TTL_SECONDS);
        msg_builder.set_payload(ContentEncoding::Aes128Gcm, payload_bytes);
        msg_builder.set_vapid_signature(vapid_sig);

        let message = msg_builder
            .build()
            .map_err(|e| DoorError::Internal(format!("web push encryption error: {e}")))?;

        let mut req = self
            .client
            .post(message.endpoint.to_string())
            .header("TTL", message.ttl.to_string());

        if let Some(urgency) = message.urgency {
            req = req.header("Urgency", urgency.to_string());
        }
        if let Some(topic) = message.topic {
            req = req.header("Topic", topic);
        }

        if let Some(encrypted) = message.payload {
            req = req
                .header("Content-Encoding", encrypted.content_encoding.to_str())
                .header("Content-Type", "application/octet-stream");
            for (k, v) in encrypted.crypto_headers {
                req = req.header(k, v);
            }
            req = req.body(encrypted.content);
        }

        let resp = req
            .send()
            .await
            .map_err(|e| DoorError::Internal(format!("push request failed: {e}")))?;

        let status = resp.status();
        if status.is_success() {
            debug!(endpoint = %sub.endpoint, status = status.as_u16(), "web push delivered");
            Ok(SendOutcome::Delivered)
        } else if status == StatusCode::NOT_FOUND || status == StatusCode::GONE {
            Ok(SendOutcome::Gone(status))
        } else {
            let body = resp.text().await.unwrap_or_default();
            Err(DoorError::Internal(format!(
                "push service returned HTTP {}: {}",
                status.as_u16(),
                body.chars().take(256).collect::<String>()
            )))
        }
    }
}

enum SendOutcome {
    Delivered,
    Gone(StatusCode),
}

fn load_or_generate_vapid(
    store: &DoorStore,
) -> DoorResult<(PartialVapidSignatureBuilder, String)> {
    if let Some(pem) = store.get_kv(KV_VAPID_PRIVATE_PEM)? {
        match VapidSignatureBuilder::from_pem_no_sub(pem.as_bytes()) {
            Ok(builder) => {
                let derived_pub = B64_URL.encode(builder.get_public_key());
                let stored_pub = store.get_kv(KV_VAPID_PUBLIC_KEY)?;
                if stored_pub.as_deref() != Some(derived_pub.as_str()) {
                    store.set_kv(KV_VAPID_PUBLIC_KEY, &derived_pub)?;
                }
                return Ok((builder, derived_pub));
            }
            Err(err) => {
                warn!(error = %err, "stored VAPID private key is invalid; regenerating keypair");
            }
        }
    }

    let (pem, public_key, builder) = generate_vapid_keypair()?;
    store.set_kv(KV_VAPID_PRIVATE_PEM, &pem)?;
    store.set_kv(KV_VAPID_PUBLIC_KEY, &public_key)?;
    info!("generated and persisted new VAPID P-256 keypair");
    Ok((builder, public_key))
}

/// Generates a fresh P-256 VAPID keypair encoded as RFC 5915 SEC1 PEM + URL-safe base64 public key.
fn generate_vapid_keypair() -> DoorResult<(String, String, PartialVapidSignatureBuilder)> {
    for _ in 0..8 {
        let priv_bytes = random_32_bytes();
        let priv_b64 = B64_URL.encode(priv_bytes);
        let Ok(partial) = VapidSignatureBuilder::from_base64_no_sub(&priv_b64) else {
            continue;
        };

        let pub_bytes = partial.get_public_key();
        if pub_bytes.len() != 65 || pub_bytes[0] != 0x04 {
            continue;
        }

        let pem = encode_sec1_p256_pem(&priv_bytes, &pub_bytes);
        let verified = VapidSignatureBuilder::from_pem_no_sub(pem.as_bytes()).map_err(|e| {
            DoorError::Internal(format!("generated VAPID PEM failed verification: {e}"))
        })?;
        let public_key = B64_URL.encode(verified.get_public_key());
        return Ok((pem, public_key, verified));
    }

    Err(DoorError::Internal(
        "failed to generate valid P-256 VAPID keypair".to_string(),
    ))
}

fn random_32_bytes() -> [u8; 32] {
    #[cfg(unix)]
    if let Ok(mut file) = std::fs::File::open("/dev/urandom") {
        let mut buf = [0u8; 32];
        if file.read_exact(&mut buf).is_ok() {
            return buf;
        }
    }

    // Portable CSPRNG fallback using UUIDv4 (backed by getrandom) condensed via SHA-256.
    let mut hasher = Sha256::new();
    for _ in 0..4 {
        hasher.update(Uuid::new_v4().as_bytes());
    }
    hasher.finalize().into()
}

/// Encodes a P-256 private scalar (32 bytes) and uncompressed public point (65 bytes)
/// into an OpenSSL-compatible RFC 5915 SEC1 `EC PRIVATE KEY` PEM document.
fn encode_sec1_p256_pem(private_key: &[u8; 32], uncompressed_public_key: &[u8]) -> String {
    debug_assert_eq!(uncompressed_public_key.len(), 65);

    // ASN.1 DER EcPrivateKey (total 121 bytes):
    //   30 77                                     SEQUENCE (119 bytes)
    //     02 01 01                                INTEGER 1 (version)
    //     04 20 <32-byte private key>             OCTET STRING (32 bytes)
    //     A0 0A 06 08 2A 86 48 CE 3D 03 01 07     [0] OID 1.2.840.10045.3.1.7 (prime256v1)
    //     A1 44 03 42 00 <65-byte public key>     [1] BIT STRING (0 unused bits + 65 bytes)
    let mut der = Vec::with_capacity(121);
    der.extend_from_slice(&[0x30, 0x77, 0x02, 0x01, 0x01, 0x04, 0x20]);
    der.extend_from_slice(private_key);
    der.extend_from_slice(&[
        0xA0, 0x0A, 0x06, 0x08, 0x2A, 0x86, 0x48, 0xCE, 0x3D, 0x03, 0x01, 0x07,
    ]);
    der.extend_from_slice(&[0xA1, 0x44, 0x03, 0x42, 0x00]);
    der.extend_from_slice(uncompressed_public_key);

    let b64 = B64_STD.encode(&der);
    let mut pem = String::from("-----BEGIN EC PRIVATE KEY-----\n");
    for chunk in b64.as_bytes().chunks(64) {
        if let Ok(line) = std::str::from_utf8(chunk) {
            pem.push_str(line);
            pem.push('\n');
        }
    }
    pem.push_str("-----END EC PRIVATE KEY-----\n");
    pem
}

fn validate_subscription(
    sub: PushSubscription,
    allow_insecure_local_endpoints: bool,
) -> DoorResult<PushSubscription> {
    let endpoint_raw = sub.endpoint.trim();
    if endpoint_raw.is_empty() || endpoint_raw.len() > MAX_ENDPOINT_LEN {
        return Err(DoorError::InvalidArgument(
            "invalid push subscription endpoint".to_string(),
        ));
    }

    let parsed = reqwest::Url::parse(endpoint_raw).map_err(|_| {
        DoorError::InvalidArgument("invalid push subscription endpoint URL".to_string())
    })?;

    let scheme = parsed.scheme();
    if !allow_insecure_local_endpoints {
        if scheme != "https" {
            return Err(DoorError::InvalidArgument(
                "push subscription endpoint must use https".to_string(),
            ));
        }
        let host = parsed
            .host_str()
            .ok_or_else(|| DoorError::InvalidArgument("push endpoint missing host".to_string()))?;
        if is_blocked_push_host(host) {
            return Err(DoorError::InvalidArgument(
                "push subscription endpoint host is not allowed".to_string(),
            ));
        }
    } else if scheme != "http" && scheme != "https" {
        return Err(DoorError::InvalidArgument(
            "push subscription endpoint must use http or https".to_string(),
        ));
    }

    let p256dh_bytes = decode_flexible_b64(sub.keys.p256dh.trim())
        .map_err(|_| DoorError::InvalidArgument("invalid p256dh base64 encoding".to_string()))?;
    if p256dh_bytes.len() != 65 || p256dh_bytes[0] != 0x04 {
        return Err(DoorError::InvalidArgument(
            "invalid p256dh public key (expected 65-byte uncompressed P-256 point)".to_string(),
        ));
    }

    let auth_bytes = decode_flexible_b64(sub.keys.auth.trim())
        .map_err(|_| DoorError::InvalidArgument("invalid auth base64 encoding".to_string()))?;
    if auth_bytes.len() != 16 {
        return Err(DoorError::InvalidArgument(
            "invalid auth secret (expected 16 bytes)".to_string(),
        ));
    }

    Ok(PushSubscription {
        endpoint: parsed.to_string(),
        keys: PushSubscriptionKeys {
            p256dh: B64_URL.encode(&p256dh_bytes),
            auth: B64_URL.encode(&auth_bytes),
        },
    })
}

fn is_blocked_push_host(raw_host: &str) -> bool {
    let host = raw_host
        .trim_start_matches('[')
        .trim_end_matches(']')
        .trim_end_matches('.')
        .to_ascii_lowercase();
    if host.is_empty() || host == "localhost" || host.ends_with(".localhost") {
        return true;
    }
    host.parse::<IpAddr>().is_ok()
}

fn decode_flexible_b64(raw: &str) -> Result<Vec<u8>, base64::DecodeError> {
    let normalized = raw.replace('+', "-").replace('/', "_");
    let stripped = normalized.trim_end_matches('=');
    B64_URL.decode(stripped)
}

fn serialize_push_payload(payload: &PushPayload) -> DoorResult<Vec<u8>> {
    let bytes = serde_json::to_vec(payload)?;
    if bytes.len() <= MAX_PAYLOAD_BYTES {
        return Ok(bytes);
    }

    let mut truncated = payload.clone();
    truncated.body = truncated.body.chars().take(240).collect();
    truncated.title = truncated.title.chars().take(120).collect();
    let trimmed_bytes = serde_json::to_vec(&truncated)?;
    if trimmed_bytes.len() > MAX_PAYLOAD_BYTES {
        return Err(DoorError::InvalidArgument(
            "push payload exceeds maximum allowed size".to_string(),
        ));
    }
    Ok(trimmed_bytes)
}
