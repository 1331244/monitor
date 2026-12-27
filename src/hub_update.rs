//! Admin interface to the optional host-side Docker Compose updater.

use std::fs::{self, OpenOptions};
use std::io;
use std::path::{Path, PathBuf};

use axum::http::{header, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::{Deserialize, Serialize};

use crate::api::{answer, fail, Admin};

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
enum State {
    Unavailable,
    Idle,
    Queued,
    Running,
    Success,
    Current,
    Error,
}

#[derive(Deserialize, Serialize)]
struct Status {
    state: State,
}

// Requiring a JSON object also prevents a cross-origin HTML form from
// requesting an update, including in browsers that omit Fetch Metadata.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct UpdateRequest {}

fn directory() -> PathBuf {
    std::env::var_os("MONITOR_UPDATE_DIR").map_or_else(|| PathBuf::from("/run/monitor-update"), PathBuf::from)
}

fn pending(dir: &Path) -> PathBuf {
    dir.join("requests/pending")
}

fn read_state(dir: &Path) -> State {
    let state = fs::read(dir.join("status/status.json"))
        .ok()
        .and_then(|content| serde_json::from_slice::<Status>(&content).ok())
        .map_or(State::Unavailable, |status| status.state);
    if matches!(state, State::Unavailable | State::Running) {
        return state;
    }
    if pending(dir).symlink_metadata().is_ok() {
        return State::Queued;
    }
    state
}

fn reply(code: StatusCode, state: State) -> Response {
    (code, [(header::CACHE_CONTROL, "no-store")], Json(Status { state })).into_response()
}

pub async fn status(_: Admin) -> Response {
    reply(StatusCode::OK, read_state(&directory()))
}

pub async fn request(_: Admin, Json(_): Json<UpdateRequest>) -> Response {
    queue(&directory())
}

fn queue(dir: &Path) -> Response {
    match read_state(dir) {
        State::Unavailable => return answer(StatusCode::SERVICE_UNAVAILABLE, "宿主机尚未启用 Hub 在线更新"),
        state @ (State::Queued | State::Running) => return reply(StatusCode::ACCEPTED, state),
        _ => {}
    }
    // The host takes the presence of this file as a signal. It does not read
    // file contents or take any arguments from the panel.
    match OpenOptions::new().write(true).create_new(true).open(pending(dir)) {
        Ok(_) => reply(StatusCode::ACCEPTED, State::Queued),
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
            reply(StatusCode::ACCEPTED, read_state(dir))
        }
        Err(error) => fail(error),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn queues_one_request_only_when_the_host_is_ready() {
        let tmp = crate::TempDir::new("hub-update");
        let dir = &tmp.0;
        fs::create_dir(dir.join("requests")).unwrap();
        fs::create_dir(dir.join("status")).unwrap();
        let status_file = dir.join("status/status.json");

        assert_eq!(queue(dir).status(), StatusCode::SERVICE_UNAVAILABLE);
        assert!(!pending(dir).exists());
        fs::write(&status_file, br#"{"state":"idle"}"#).unwrap();
        assert_eq!(queue(dir).status(), StatusCode::ACCEPTED);
        assert_eq!(read_state(dir), State::Queued);
        assert_eq!(queue(dir).status(), StatusCode::ACCEPTED);
        assert_eq!(fs::read_dir(dir.join("requests")).unwrap().count(), 1);

        fs::write(&status_file, br#"{"state":"running"}"#).unwrap();
        assert_eq!(read_state(dir), State::Running);
        assert_eq!(queue(dir).status(), StatusCode::ACCEPTED);
        fs::remove_file(pending(dir)).unwrap();
        fs::write(&status_file, br#"{"state":"success"}"#).unwrap();
        assert_eq!(read_state(dir), State::Success);
    }
}
