use axum::Router;
use door_proto::{DoorError, DoorResult};
use hyper_util::rt::{TokioExecutor, TokioIo};
use hyper_util::server::conn::auto::Builder as AutoBuilder;
use hyper_util::service::TowerToHyperService;
use rustls::ServerConfig as RustlsServerConfig;
use rustls_pki_types::pem::PemObject;
use rustls_pki_types::{CertificateDer, PrivateKeyDer};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio::net::TcpListener;
use tokio_rustls::TlsAcceptor;
use tokio_util::sync::CancellationToken;
use tracing::debug;

pub fn expand_tilde(path: &Path) -> PathBuf {
    let raw = path.to_string_lossy();
    if let Some(rest) = raw.strip_prefix("~/")
        && let Ok(home) = std::env::var("HOME")
        && !home.is_empty()
    {
        return PathBuf::from(home).join(rest);
    }
    path.to_path_buf()
}

pub fn load_tls_acceptor(
    cert_path: Option<&Path>,
    key_path: Option<&Path>,
) -> DoorResult<Option<TlsAcceptor>> {
    match (cert_path, key_path) {
        (None, None) => Ok(None),
        (Some(_), None) | (None, Some(_)) => Err(DoorError::InvalidArgument(
            "both server.tls_cert and server.tls_key must be set together".to_string(),
        )),
        (Some(cert_raw), Some(key_raw)) => {
            let cert_file = expand_tilde(cert_raw);
            let key_file = expand_tilde(key_raw);

            let certs: Vec<CertificateDer<'static>> = CertificateDer::pem_file_iter(&cert_file)
                .map_err(|err| {
                    DoorError::InvalidArgument(format!(
                        "failed to open TLS certificate {}: {err}",
                        cert_file.display()
                    ))
                })?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|err| {
                    DoorError::InvalidArgument(format!(
                        "failed to parse TLS certificate {}: {err}",
                        cert_file.display()
                    ))
                })?;

            if certs.is_empty() {
                return Err(DoorError::InvalidArgument(format!(
                    "no certificates found in {}",
                    cert_file.display()
                )));
            }

            let key = PrivateKeyDer::from_pem_file(&key_file).map_err(|err| {
                DoorError::InvalidArgument(format!(
                    "failed to load TLS private key {}: {err}",
                    key_file.display()
                ))
            })?;

            let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
            let mut server_config = RustlsServerConfig::builder_with_provider(provider)
                .with_safe_default_protocol_versions()
                .map_err(|err| {
                    DoorError::InvalidArgument(format!("failed to initialize TLS protocol versions: {err}"))
                })?
                .with_no_client_auth()
                .with_single_cert(certs, key)
                .map_err(|err| {
                    DoorError::InvalidArgument(format!("invalid TLS certificate/key pair: {err}"))
                })?;
            server_config.alpn_protocols = vec![b"h2".to_vec(), b"http/1.1".to_vec()];

            Ok(Some(TlsAcceptor::from(Arc::new(server_config))))
        }
    }
}

pub async fn serve_tls(
    listener: TcpListener,
    acceptor: TlsAcceptor,
    router: Router,
    cancel: CancellationToken,
) -> std::io::Result<()> {
    let mut conns = tokio::task::JoinSet::new();

    loop {
        let (stream, peer) = tokio::select! {
            _ = cancel.cancelled() => break,
            res = listener.accept() => match res {
                Ok(pair) => pair,
                Err(err) => {
                    debug!(error = %err, "TLS accept error");
                    continue;
                }
            }
        };

        let acceptor = acceptor.clone();
        let router = router.clone();
        let conn_cancel = cancel.clone();

        conns.spawn(async move {
            let tls_stream = match acceptor.accept(stream).await {
                Ok(s) => s,
                Err(err) => {
                    debug!(peer = %peer, error = %err, "TLS handshake failed");
                    return;
                }
            };

            let io = TokioIo::new(tls_stream);
            let service = TowerToHyperService::new(router);
            let builder = AutoBuilder::new(TokioExecutor::new());
            let conn = builder.serve_connection_with_upgrades(io, service);
            tokio::pin!(conn);

            tokio::select! {
                res = conn.as_mut() => {
                    if let Err(err) = res {
                        debug!(peer = %peer, error = %err, "TLS connection closed with error");
                    }
                }
                _ = conn_cancel.cancelled() => {
                    conn.as_mut().graceful_shutdown();
                    let _ = tokio::time::timeout(
                        std::time::Duration::from_secs(3),
                        conn.as_mut(),
                    ).await;
                }
            }
        });

        while conns.try_join_next().is_some() {}
    }

    let _ = tokio::time::timeout(std::time::Duration::from_secs(3), async {
        while conns.join_next().await.is_some() {}
    })
    .await;
    conns.abort_all();
    Ok(())
}
