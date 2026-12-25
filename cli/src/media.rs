use crate::{
    oidc::{self, Session},
    output::{Context, Error, Result},
};
use reqwest::Client;

pub fn media_id(session: &Session, uri_or_id: &str) -> Result<String> {
    let id = if uri_or_id.starts_with("mxc://") {
        let uri: &matrix_sdk::ruma::MxcUri = uri_or_id.into();
        let (server, id) = uri.parts().context("invalid MXC URI")?;
        if server.as_str() != session.server_name {
            return Err(Error::new(
                "owner deletion requires media on this account's Matrix server",
            ));
        }
        id.to_owned()
    } else {
        uri_or_id.to_owned()
    };
    if id.is_empty()
        || !id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err(Error::code("invalid media ID", "M_INVALID_PARAM"));
    }
    Ok(id)
}

pub async fn delete(client: &Client, session: &Session, media: &str) -> Result<()> {
    let id = media_id(session, media)?;
    let path = format!("/_matrix/client/unstable/io.telecrypt/media/{id}");
    let url = oidc::endpoint(&session.homeserver)?
        .join(&path)
        .context("invalid media deletion URL")?;
    let response = client
        .delete(url)
        .bearer_auth(&session.access_token)
        .send()
        .await
        .context("owner media deletion request failed; retry cleanup")?;
    let status = response.status().as_u16();
    if status == 200 {
        return Ok(());
    }
    let data: serde_json::Value = response.json().await.unwrap_or_default();
    match (status, data["errcode"].as_str()) {
        (404, Some("M_NOT_FOUND")) => Ok(()),
        (401, Some("M_UNKNOWN_TOKEN")) => Err(Error::code(
            "Matrix access token expired (HTTP 401)",
            "M_UNKNOWN_TOKEN",
        )),
        (400, _) => Err(Error::code(
            "owner media deletion rejected an invalid media ID (HTTP 400)",
            "M_INVALID_PARAM",
        )),
        (403, _) => Err(Error::code(
            "owner media deletion forbidden; only the original uploader may physically delete media (HTTP 403)",
            "M_FORBIDDEN",
        )),
        (503, _) => Err(Error::code(
            "media storage is unavailable; retry owner media deletion (HTTP 503)",
            "RETRYABLE",
        )),
        _ => Err(Error::new(format!(
            "owner media deletion failed (HTTP {status}); attachment was retained"
        ))),
    }
}

pub async fn upload(
    client: &Client,
    session: &Session,
    mxc_uri: &str,
    ciphertext: Vec<u8>,
) -> Result<()> {
    let uri: &matrix_sdk::ruma::MxcUri = mxc_uri.into();
    let (server, id) = uri.parts().context("invalid preallocated media URI")?;
    let path = format!("/_matrix/media/v3/upload/{server}/{id}");
    let url = oidc::endpoint(&session.homeserver)?
        .join(&path)
        .context("invalid media upload URL")?;
    let response = client
        .put(url)
        .bearer_auth(&session.access_token)
        .header(reqwest::header::CONTENT_TYPE, "application/octet-stream")
        .body(ciphertext)
        .send()
        .await
        .context("media upload failed")?;
    if !response.status().is_success() {
        let status = response.status().as_u16();
        let data: serde_json::Value = response.json().await.unwrap_or_default();
        if status == 401 && data["errcode"].as_str() == Some("M_UNKNOWN_TOKEN") {
            return Err(Error::code(
                "Matrix access token expired (HTTP 401)",
                "M_UNKNOWN_TOKEN",
            ));
        }
        if status == 413 || data["errcode"].as_str() == Some("M_TOO_LARGE") {
            return Err(Error::code(
                "media upload failed (HTTP 413, M_TOO_LARGE)",
                "M_TOO_LARGE",
            ));
        }
        if status == 429 || data["errcode"].as_str() == Some("M_LIMIT_EXCEEDED") {
            return Err(Error::code(
                "media upload rate limited (HTTP 429, M_LIMIT_EXCEEDED)",
                "M_LIMIT_EXCEEDED",
            ));
        }
        return Err(Error::new(format!("media upload failed (HTTP {status})")));
    }
    Ok(())
}

pub async fn download(
    client: &Client,
    session: &Session,
    mxc_uri: &str,
    max_bytes: u64,
) -> Result<Vec<u8>> {
    let uri: &matrix_sdk::ruma::MxcUri = mxc_uri.into();
    let (server, id) = uri.parts().context("invalid attachment media URI")?;
    let path = format!("/_matrix/client/v1/media/download/{server}/{id}");
    let url = oidc::endpoint(&session.homeserver)?
        .join(&path)
        .context("invalid media download URL")?;
    let mut response = client
        .get(url)
        .bearer_auth(&session.access_token)
        .send()
        .await
        .context("cannot download encrypted media")?;
    if !response.status().is_success() {
        let status = response.status().as_u16();
        let data: serde_json::Value = response.json().await.unwrap_or_default();
        if status == 401 && data["errcode"].as_str() == Some("M_UNKNOWN_TOKEN") {
            return Err(Error::code(
                "Matrix access token expired (HTTP 401)",
                "M_UNKNOWN_TOKEN",
            ));
        }
        return Err(Error::new(format!(
            "cannot download encrypted media (HTTP {status})"
        )));
    }
    if let Some(len) = response.content_length()
        && len > max_bytes
    {
        return Err(Error::code(
            "downloaded media exceeds the 128 MiB limit",
            "FILE_TOO_LARGE",
        ));
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .context("cannot read encrypted media response")?
    {
        if (bytes.len() as u64).saturating_add(chunk.len() as u64) > max_bytes {
            return Err(Error::code(
                "downloaded media exceeds the 128 MiB limit",
                "FILE_TOO_LARGE",
            ));
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}
