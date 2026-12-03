//! The installed host's remote-access API, reached with the local web token (like `toodo remote`).

use std::{fs, path::Path, time::Duration};

use serde_json::{Value, json};

#[derive(serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RemoteOp {
    Connect,
    Disconnect,
    Forget,
}

fn remote(op: Option<RemoteOp>) -> Result<Value, String> {
    let install = super::read_install_record()?;
    let (host, port) = install["listen"]
        .as_str()
        .and_then(|listen| listen.rsplit_once(':'))
        .and_then(|(host, port)| Some((host, port.parse::<u16>().ok()?)))
        .ok_or("the server install record has no valid listen address")?;
    let host = match host {
        "0.0.0.0" => "127.0.0.1",
        "[::]" => "[::1]",
        host => host,
    };
    let base = format!("http://{host}:{port}");
    let data_dir = install["dataDir"]
        .as_str()
        .ok_or("the server install record has no data directory")?;
    let token = fs::read_to_string(Path::new(data_dir).join("web-token"))
        .map_err(|err| format!("could not read the server's web token: {err}"))?;
    let auth = format!("Bearer {}", token.trim());
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .proxy(None)
        .max_redirects(0)
        .http_status_as_error(false)
        .timeout_global(Some(Duration::from_secs(10)))
        .build()
        .into();
    let url = format!("{base}/api/remote");
    let response = match op {
        None => agent.get(&url).header("Authorization", &auth).call(),
        Some(op) => agent
            .post(&url)
            .header("Authorization", &auth)
            .header("Content-Type", "application/json")
            .send(json!({ "op": op }).to_string()),
    };
    let view = read_reply(response)?;
    // /api/remote can say "online" before the relay has registered the host ID with toodo.dev.
    // Until then account/open cannot issue a grant for this machine.
    if view["state"] == "online" && view["relayHost"].is_string() {
        let host_status = read_reply(agent.get(format!("{base}/api/host")).call())?;
        if host_status["relay"]["state"] != "online" {
            return Ok(json!({
                "state": "starting",
                "handle": view["handle"],
                "service": view["service"],
            }));
        }
    }
    Ok(view)
}

fn read_reply(
    response: Result<ureq::http::Response<ureq::Body>, ureq::Error>,
) -> Result<Value, String> {
    let mut response = response.map_err(|err| format!("could not reach the local server: {err}"))?;
    let status = response.status();
    let body = response.body_mut().read_to_string();
    if !status.is_success() {
        let detail = body.ok().and_then(|text| {
            let reply: Value = serde_json::from_str(&text).ok()?;
            reply["message"].as_str().map(str::to_owned)
        });
        return Err(format!(
            "the local server answered HTTP {}: {}",
            status.as_u16(),
            detail.as_deref().unwrap_or_else(|| status.canonical_reason().unwrap_or("request failed")),
        ));
    }
    let body = body.map_err(|err| format!("could not read the local server's reply: {err}"))?;
    serde_json::from_str(&body).map_err(|err| format!("invalid local server reply: {err}"))
}

#[tauri::command]
pub async fn server_remote(op: Option<RemoteOp>) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || remote(op))
        .await
        .map_err(|err| err.to_string())?
}
