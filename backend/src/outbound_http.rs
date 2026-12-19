use crate::error::AppError;
use std::{net::IpAddr, time::Duration};

pub(crate) mod client_ip;
mod zap;
pub(crate) use zap::ZapTransport;

pub async fn safe_client(url: &reqwest::Url) -> Result<reqwest::Client, AppError> {
    if url.scheme() != "https"
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
        || url.port_or_known_default() != Some(443)
    {
        return Err(AppError::BadRequest(
            "Federation requires an HTTPS URL on port 443".into(),
        ));
    }
    let host = url.host_str().ok_or_else(|| {
        AppError::BadRequest("Federation requires an HTTPS URL on port 443".into())
    })?;
    let addresses = resolve_public_https(host).await?;
    reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .resolve_to_addrs(host, &addresses)
        .timeout(Duration::from_secs(15))
        .connect_timeout(Duration::from_secs(5))
        .build()
        .map_err(|error| AppError::Internal(error.into()))
}

pub(crate) async fn resolve_public_https(
    host: &str,
) -> Result<Vec<std::net::SocketAddr>, AppError> {
    let addresses: Vec<_> =
        tokio::time::timeout(Duration::from_secs(5), tokio::net::lookup_host((host, 443)))
            .await
            .map_err(|_| AppError::BadGateway("Federation DNS lookup timed out".into()))?
            .map_err(|_| AppError::BadGateway("Federation DNS lookup failed".into()))?
            .collect();
    if addresses.is_empty() || addresses.iter().any(|a| !public_ip(a.ip())) {
        return Err(AppError::BadRequest(
            "Federation endpoint must resolve to public addresses".into(),
        ));
    }
    Ok(addresses)
}
pub(crate) fn public_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v) => {
            let o = v.octets();
            !v.is_private()
                && !v.is_loopback()
                && !v.is_link_local()
                && !v.is_multicast()
                && !v.is_unspecified()
                && !v.is_broadcast()
                && o[0] != 0
                && o[0] < 224
                && !(o[0] == 100 && (64..128).contains(&o[1]))
                && !(o[0] == 192 && o[1] == 0)
                && !(o[0] == 198 && (o[1] == 18 || o[1] == 19))
                && !v.is_documentation()
        }
        IpAddr::V6(v) => {
            if let Some(v4) = v.to_ipv4_mapped() {
                return public_ip(IpAddr::V4(v4));
            }
            let seg = v.segments();
            (seg[0] & 0xe000) == 0x2000
                && !(seg[0] == 0x2001 && (seg[1] <= 0x01ff || seg[1] == 0x0db8))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn rejects_non_public_destinations() {
        for url in [
            "https://127.0.0.1/inbox",
            "https://10.0.0.1/inbox",
            "http://example.com/inbox",
            "https://example.com:8443/inbox",
            "https://user:pass@example.com/inbox",
        ] {
            assert!(
                safe_client(&reqwest::Url::parse(url).unwrap())
                    .await
                    .is_err(),
                "{url}"
            );
        }
    }
}
