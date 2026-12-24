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
