//! A white-label build's companion server: Loop's team server (`packages/loop`), started at
//! launch so one app is all a user opens. Set at build time:
//! - `OPENCODE_RUNE_LOOP_SERVER`: the server's entry script, absolute or beside the executable
//!   (`../Resources/loop/src/cli.ts` in a macOS bundle). Unset: no companion, as in OpenCode.
//! - `OPENCODE_RUNE_LOOP_NODE`: the Node.js to run it with: a bare name looked up on `PATH`
//!   (default `node`), an absolute path, or a path beside the executable (a bundled Node.js,
//!   `../Resources/node/bin/node`).
//! - `OPENCODE_RUNE_LOOP_PORT`: its port (default `7420`, where the Loop plugin looks first).
//!
//! A server already answering on the port is reused. The server is told this app's process id
//! (`LOOP_PARENT_PID`) and exits on its own within two seconds of the app quitting or dying, so
//! there is nothing to stop here.
#![cfg(not(target_arch = "wasm32"))]

use std::net::{SocketAddr, TcpStream};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::time::Duration;

const SCRIPT: Option<&str> = option_env!("OPENCODE_RUNE_LOOP_SERVER");
const NODE: &str = match option_env!("OPENCODE_RUNE_LOOP_NODE") {
    Some(node) => node,
    None => "node",
};
const PORT: &str = match option_env!("OPENCODE_RUNE_LOOP_PORT") {
    Some(port) => port,
    None => "7420",
};

/// Starts the companion server unless this build has none or one already answers.
pub(crate) fn start() {
    let Some(script) = SCRIPT.filter(|s| !s.is_empty()) else { return };
    let Ok(addr) = format!("127.0.0.1:{PORT}").parse::<SocketAddr>() else { return };
    if TcpStream::connect_timeout(&addr, Duration::from_millis(300)).is_ok() {
        return;
    }
    let Some(script) = beside_exe(script) else { return };
    // A bare name is a command on `PATH`; anything with a separator is a file like the script.
    let node = if NODE.contains('/') { beside_exe(NODE) } else { Some(PathBuf::from(NODE)) };
    let Some(node) = node else { return };
    let Some(dir) = script.parent().and_then(|src| src.parent()).map(PathBuf::from) else { return };
    let log = crate::dirs::logs()
        .and_then(|logs| std::fs::create_dir_all(&logs).ok().map(|()| logs.join("loop-server.log")))
        .and_then(|path| std::fs::OpenOptions::new().create(true).append(true).open(path).ok());
    let (out, err) = match log.as_ref().and_then(|f| Some((f.try_clone().ok()?, f.try_clone().ok()?))) {
        Some((out, err)) => (Stdio::from(out), Stdio::from(err)),
        None => (Stdio::null(), Stdio::null()),
    };
    let spawned = Command::new(&node)
        .arg(&script)
        .args(["serve", "--port", PORT])
        .current_dir(dir)
        .env("LOOP_PARENT_PID", std::process::id().to_string())
        .stdin(Stdio::null())
        .stdout(out)
        .stderr(err)
        .spawn();
    if let Err(e) = spawned {
        eprintln!("loop server: could not start {} with {}: {e}", script.display(), node.display());
    }
}

/// `path` as is when absolute, else relative to the executable's folder (`Contents/MacOS`).
fn beside_exe(path: &str) -> Option<PathBuf> {
    let path = PathBuf::from(path);
    if path.is_absolute() {
        return Some(path);
    }
    Some(std::env::current_exe().ok()?.parent()?.join(path))
}
