//! The shell tool: a model-written command handed to `/bin/sh -c`.
//!
//! **There is no sandbox.** The command runs as the user, with the user's own
//! privileges, and can read and write anything they can. It ran under a
//! `sandbox-exec` seatbelt profile until 2026-07-31; that boundary is gone —
//! `docs/open-decisions.md` §1.7 records why, and keeps the profile's four
//! measured findings for whoever builds a per-platform replacement. What stands
//! in its place is the grant: `run_command` ships off, and its only "on"
//! position is read+write (`saturn::POLICY` declares it write-capable), so
//! turning it on is a deliberate act rather than a setting that looked narrow.
//!
//! Nothing here reads the command, and *that* has not changed. Parsing a shell
//! line to decide whether it is safe is a losing game — `$(...)`, `eval`, a
//! base64 pipe, a script the command downloads — so a deny-list of `rm` and
//! `sudo` would be theatre. Losing the kernel boundary is not a reason to fill
//! the vacuum with a worse one. The command is always an argv element, never
//! interpolated into anything.
//!
//! The cwd is the chat session's working directory: where the command starts,
//! and what the model is told it is working in. It is user-chosen (a folder
//! picker, defaulting to `$HOME`) and validated — absolute, creatable — because
//! a path the picker takes and `run` later refuses is a setting the user cannot
//! fix from the UI. It is no longer a boundary: the model is *asked* to stay
//! inside it by the tool description, and nothing enforces that.

use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// The command gets a cleared environment; this is the whole `PATH`. Homebrew's
/// two prefixes are in it because that is where a user's `rg`, `jq` or `gh`
/// actually lives on a Mac.
const PATH: &str = "/usr/bin:/bin:/usr/sbin:/sbin:/usr/local/bin:/opt/homebrew/bin";
/// Wall-clock ceiling for one command.
const DEADLINE: Duration = Duration::from_secs(60);
/// Bytes kept per stream while the command runs. Well above the render cap so
/// truncation is decided once, at the end, but bounded so `yes` cannot grow the
/// process without limit.
const MAX_CAPTURE: usize = 400_000;
/// Chars of rendered result handed back. Mirrors `MAX_TOOL_RESULT` in
/// `saturn.rs` (20_000) — deliberately duplicated rather than imported, so this
/// module stays independent of the chat loop; keep the two in step.
const MAX_OUTPUT: usize = 20_000;

/// `$HOME`, resolved. The default working directory, and what `abbreviate`
/// measures a path against.
fn home() -> Result<PathBuf, String> {
    let raw = std::env::var("HOME").unwrap_or_default();
    if raw.is_empty() {
        return Err("HOME is not set, so there is no default working directory".into());
    }
    std::fs::canonicalize(&raw).map_err(|e| format!("cannot resolve home directory {raw}: {e}"))
}

/// Is this a shape `cwd_dir` will accept? The command that stores a session's
/// directory validates with this instead of keeping its own copy of the rule: a
/// path the picker takes and `run` later refuses is a setting the user cannot
/// fix from the UI.
///
/// Shape only. Whether the directory can actually be created is `cwd_dir`'s
/// answer, at the moment it matters.
pub fn valid_cwd(configured: &str) -> bool {
    let configured = configured.trim();
    configured.is_empty() || configured.starts_with("~/") || Path::new(configured).is_absolute()
}

/// Resolve a session's stored directory to a real, existing, canonical path.
/// `configured` is what the session row holds; empty means `$HOME`.
pub fn cwd_dir(configured: &str) -> Result<PathBuf, String> {
    let configured = configured.trim();
    let dir = if configured.is_empty() {
        home()?
    } else if let Some(rest) = configured.strip_prefix("~/") {
        // the UI renders stored paths tilde-abbreviated, so the abbreviated
        // spelling has to round-trip. `~` is shell syntax, not path syntax —
        // nothing below this expands it
        home()?.join(rest)
    } else {
        let dir = PathBuf::from(configured);
        if !dir.is_absolute() {
            return Err(format!("directory must be an absolute path, got \"{configured}\""));
        }
        dir
    };
    std::fs::create_dir_all(&dir)
        .map_err(|e| format!("cannot create directory {}: {e}", dir.display()))?;
    // canonicalize AFTER create_dir_all: it fails on a path that does not exist.
    // The resolved spelling is what `abbreviate` strips `$HOME` off, so the
    // composer's `~/…` round trip depends on this.
    std::fs::canonicalize(&dir)
        .map_err(|e| format!("cannot resolve directory {}: {e}", dir.display()))
}

/// `$HOME` written back as `~` — how a path is shown in the composer, and the
/// spelling `cwd_dir` reads back. Kept here beside `cwd_dir` so the two halves
/// of the round trip cannot drift.
pub fn abbreviate(dir: &Path) -> String {
    let raw = dir.to_string_lossy().into_owned();
    let Ok(home) = home() else { return raw };
    match dir.strip_prefix(&home) {
        Ok(rest) if rest.as_os_str().is_empty() => "~".to_string(),
        Ok(rest) => format!("~/{}", rest.display()),
        Err(_) => raw,
    }
}

/// The git branch checked out in a session's directory, or `""` when there
/// isn't one — not a repository, no `git`, a resolve failure. The composer shows
/// it under the cwd chip, because two worktrees of one repo render as nearly the
/// same clipped path and the branch is what tells them apart.
///
/// This is **not** a second `run` and must not grow into one: the argv is fixed,
/// nothing the model or the user wrote is ever interpolated into it, and the
/// command only reads. It sits here because this module already owns the
/// question "what directory is this session in" — `branch` is a property of that
/// same resolved directory, so it shares `cwd_dir`'s `~/` expansion rather than
/// keeping a second copy of the rule.
///
/// `--abbrev-ref` is blank-proof inside a repository: a detached HEAD comes back
/// as the literal `HEAD`, which is worth showing and costs no fallback path.
pub fn branch(configured: &str) -> String {
    let Ok(dir) = cwd_dir(configured) else { return String::new() };
    let Ok(out) = Command::new("git")
        .args(["-C", &dir.to_string_lossy(), "rev-parse", "--abbrev-ref", "HEAD"])
        .output()
    else {
        return String::new();
    };
    if !out.status.success() {
        return String::new();
    }
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

/// Reads a child pipe to EOF on its own thread into a shared buffer.
///
/// Both pipes must be drained concurrently with the wait: a command that fills
/// the 64KB pipe buffer blocks on `write` forever while the parent sits in a
/// `try_wait` poll loop that will never see it exit. The buffer is shared
/// rather than returned by `join` so the parent never has to *wait* on these
/// threads either — a grandchild holding the write end keeps the pipe open long
/// after the leader is dead, and joining on that is the same deadlock moved one
/// process along.
fn drain<R: Read + Send + 'static>(mut pipe: R) -> (Arc<Mutex<Vec<u8>>>, std::thread::JoinHandle<()>) {
    let buf = Arc::new(Mutex::new(Vec::new()));
    let sink = Arc::clone(&buf);
    let handle = std::thread::spawn(move || {
        let mut chunk = [0u8; 8192];
        loop {
            match pipe.read(&mut chunk) {
                Ok(0) | Err(_) => return,
                Ok(n) => {
                    let mut held = sink.lock().unwrap_or_else(|e| e.into_inner());
                    if held.len() < MAX_CAPTURE {
                        held.extend_from_slice(&chunk[..n]);
                    }
                    // keep reading past the cap and discard: stopping here would
                    // block the child on a full pipe instead of letting it finish
                }
            }
        }
    });
    (buf, handle)
}

/// Give a drain thread a moment to deliver the final chunk once the child is
/// gone. Bounded on purpose — see `drain`.
fn settle(handle: &std::thread::JoinHandle<()>) {
    let until = Instant::now() + Duration::from_millis(250);
    while !handle.is_finished() && Instant::now() < until {
        std::thread::sleep(Duration::from_millis(5));
    }
}

fn taken(buf: &Arc<Mutex<Vec<u8>>>) -> String {
    let held = buf.lock().unwrap_or_else(|e| e.into_inner());
    String::from_utf8_lossy(&held).into_owned()
}

/// Cut the middle, not the tail: the head says what the command did and the
/// tail carries the error it died on. Losing either loses the answer.
fn cap(text: &str) -> String {
    let total = text.chars().count();
    if total <= MAX_OUTPUT {
        return text.to_string();
    }
    let budget = MAX_OUTPUT - 80; // leaves room for the marker line
    let head = budget * 2 / 3;
    let tail = budget - head;
    let at = |n: usize| text.char_indices().nth(n).map(|(i, _)| i).unwrap_or(text.len());
    let cut = total - head - tail;
    format!("{}\n... [{cut} characters cut from the middle] ...\n{}", &text[..at(head)], &text[at(total - tail)..])
}

fn render(code: Option<i32>, stdout: &str, stderr: &str) -> String {
    let code = match code {
        Some(c) => c.to_string(),
        None => "killed by a signal".to_string(),
    };
    let body = |s: &str| if s.trim().is_empty() { "(empty)".to_string() } else { s.trim_end().to_string() };
    cap(&format!("exit code: {code}\nstdout:\n{}\nstderr:\n{}", body(stdout), body(stderr)))
}

/// Run `command`, starting in the chat session's working directory. There is no
/// confinement — see the header. `configured_cwd` is the session's stored
/// directory; empty means `$HOME`.
///
/// There is no `write` parameter because there is nothing left for it to switch:
/// `saturn::POLICY` declares this tool write-capable, so `registry::can_call_tool`
/// refuses a "read" grant outright and a call that reaches here was granted
/// read+write.
///
/// A non-zero exit is a normal `Ok` — the model reads the code and the stderr
/// and decides what to do. `Err` is a harness failure: no directory, no shell,
/// or the deadline.
pub fn run(command: &str, configured_cwd: &str) -> Result<String, String> {
    let cwd = cwd_dir(configured_cwd)?;
    let home = home()?;
    let tmp = std::env::temp_dir();

    let mut child = Command::new("/bin/sh")
        // the command is an argv element; nothing interpolates it into anything
        .arg("-c")
        .arg(command)
        .current_dir(&cwd)
        // an interactive command must read EOF, not block on a tty that is the
        // app's own terminal
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .env_clear()
        .env("PATH", PATH)
        .env("HOME", &home)
        .env("TMPDIR", &tmp)
        .env("LANG", "en_US.UTF-8")
        .spawn()
        .map_err(|e| format!("could not start the shell: {e}"))?;

    let out = child.stdout.take().map(drain);
    let err = child.stderr.take().map(drain);

    let deadline = Instant::now() + DEADLINE;
    let mut status = None;
    let mut timed_out = false;
    loop {
        match child.try_wait() {
            Ok(Some(done)) => {
                status = Some(done);
                break;
            }
            Ok(None) => {}
            Err(e) => return Err(format!("could not wait for the command: {e}")),
        }
        if Instant::now() >= deadline {
            // ponytail: kill() reaps the leader only — a backgrounded grandchild
            // (`sh -c "sleep 999 &"`) survives the deadline and keeps running.
            // Upgrade path: process_group(0) on the child plus kill(-pgid),
            // which needs libc. Not worth a dependency until one leaks.
            let _ = child.kill();
            let _ = child.wait();
            timed_out = true;
            break;
        }
        std::thread::sleep(Duration::from_millis(20));
    }

    let mut stdout = String::new();
    let mut stderr = String::new();
    if let Some((buf, handle)) = &out {
        settle(handle);
        stdout = taken(buf);
    }
    if let Some((buf, handle)) = &err {
        settle(handle);
        stderr = taken(buf);
    }

    if timed_out {
        return Err(cap(&format!(
            "the command was killed: it was still running after {}s.\nstdout so far:\n{stdout}\nstderr so far:\n{stderr}",
            DEADLINE.as_secs()
        )));
    }
    Ok(render(status.and_then(|s| s.code()), &stdout, &stderr))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A throwaway directory under `$HOME`, per test and per process.
    fn scratch(tag: &str) -> PathBuf {
        let dir =
            home().unwrap().join("Saturn").join(format!(".bash-test-{}-{tag}", std::process::id()));
        cwd_dir(dir.to_str().unwrap()).unwrap()
    }

    #[test]
    fn cwd_must_be_absolute_but_a_leading_tilde_expands() {
        assert!(cwd_dir("relative/dir").unwrap_err().contains("absolute"));
        assert!(cwd_dir("~sneaky/dir").unwrap_err().contains("absolute"));
        // the abbreviated spelling the composer stores has to round-trip
        assert_eq!(cwd_dir("~/Saturn").unwrap(), home().unwrap().join("Saturn"));
        // nothing configured is the home directory itself
        assert_eq!(cwd_dir("").unwrap(), home().unwrap());
        assert_eq!(abbreviate(&home().unwrap()), "~");
        assert_eq!(abbreviate(&home().unwrap().join("Saturn")), "~/Saturn");
    }

    /// The composer's branch line. This crate is checked out from git, so it can
    /// ask about itself; `/usr` is the control that a directory with no
    /// repository above it reports nothing rather than a stale or inherited name.
    #[test]
    fn the_branch_is_read_from_a_repository_and_only_from_one() {
        assert!(!branch(env!("CARGO_MANIFEST_DIR")).is_empty());
        assert_eq!(branch("/usr"), "");
    }

    /// The one guarantee `run` still makes about where a command happens: it
    /// starts in the session's directory, and a relative write lands there
    /// rather than wherever the app process happens to be.
    #[test]
    fn the_command_starts_in_the_session_directory() {
        let ws = scratch("cwd");
        let out = run("pwd && echo hi > inside.txt && cat inside.txt", ws.to_str().unwrap()).unwrap();
        assert!(out.contains("exit code: 0"), "{out}");
        assert!(out.contains(ws.to_str().unwrap()), "pwd is not the session directory: {out}");
        assert!(out.contains("hi"), "{out}");
        assert!(ws.join("inside.txt").exists(), "the relative write did not land in the cwd");
        let _ = std::fs::remove_dir_all(&ws);
    }

    #[test]
    fn a_failing_command_is_ok_and_carries_its_code_and_stderr() {
        let ws = scratch("exit");
        let out = run("echo boom >&2; exit 7", ws.to_str().unwrap()).unwrap();
        assert!(out.contains("exit code: 7"), "{out}");
        assert!(out.contains("boom"), "{out}");
        let _ = std::fs::remove_dir_all(&ws);
    }

    #[test]
    fn output_is_capped_with_a_visible_marker() {
        let long = "x".repeat(MAX_OUTPUT * 2);
        let cut = cap(&long);
        assert!(cut.chars().count() <= MAX_OUTPUT, "{}", cut.chars().count());
        assert!(cut.contains("cut from the middle"));
    }
}
