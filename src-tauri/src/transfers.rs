//! Shared transfer-job plumbing for the S3/SFTP file transfers: the
//! `transfer://progress` event a transfer command streams when given a job id,
//! plus the cancel registry the transfer loops poll between chunks/parts.
//! Cancellation is cooperative and NOT an error: a cancelled loop cleans up
//! its partial output, emits a single "cancelled" terminal event, and
//! returns Ok.

use std::collections::HashSet;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use once_cell::sync::Lazy;
use serde::Serialize;
use tauri::Emitter;

/// Emit a "running" progress event after at least this many new bytes.
pub(crate) const PROGRESS_STEP: u64 = 256 * 1024;

/// …or after this long, so a slow connection still shows movement.
const PROGRESS_EVERY: Duration = Duration::from_millis(500);

/// Ids the UI asked to cancel; transfer loops poll this between chunks/parts.
static CANCELLED: Lazy<Mutex<HashSet<String>>> = Lazy::new(|| Mutex::new(HashSet::new()));

/// Ids of transfers currently running. A cancel is only honored while the job
/// is in here, so a cancel click that races a just-finished job can't strand an
/// id in CANCELLED (which clear() would then never remove).
static ACTIVE: Lazy<Mutex<HashSet<String>>> = Lazy::new(|| Mutex::new(HashSet::new()));

/// Register a live transfer, before its loop starts polling `is_cancelled`, so
/// a genuine cancel is honored and a late one (after finish) is ignored.
pub fn register(id: &str) {
    ACTIVE.lock().unwrap().insert(id.to_string());
}

pub fn cancel(id: &str) {
    CANCELLED.lock().unwrap().insert(id.to_string());
}

pub fn is_cancelled(id: &str) -> bool {
    CANCELLED.lock().unwrap().contains(id)
}

pub fn clear(id: &str) {
    CANCELLED.lock().unwrap().remove(id);
    ACTIVE.lock().unwrap().remove(id);
}

/// Flag a running transfer for cancellation (called from the transfer UI). A
/// no-op once the job has finished (no longer ACTIVE), so a cancel racing a
/// just-finished transfer can't leak an id into CANCELLED.
#[tauri::command]
pub fn transfer_cancel(id: String) -> Result<(), String> {
    if ACTIVE.lock().unwrap().contains(&id) {
        cancel(&id);
    }
    Ok(())
}

/// Payload of every `transfer://progress` event — one shape for all transfer
/// kinds so the frontend parses a single contract.
#[derive(Serialize, Clone)]
struct TransferProgress<'a> {
    id: &'a str,
    name: &'a str,
    done: u64,
    total: Option<u64>,
    /// "running" | "done" | "error" | "cancelled".
    state: &'a str,
    error: Option<&'a str>,
    /// What the job is doing right now ("Listing files…", "12 of 340 files").
    note: Option<&'a str>,
    /// Bytes that really came over the wire in this run: `done` also counts
    /// what a resumed transfer already had, which would inflate the speed.
    moved: u64,
}

/// Emit one `transfer://progress` event. All call sites go through here so the
/// payload shape can't drift between transfer kinds.
pub(crate) fn emit_progress(
    app: &tauri::AppHandle,
    id: &str,
    name: &str,
    done: u64,
    total: Option<u64>,
    state: &str,
    error: Option<&str>,
) {
    let _ = app.emit(
        "transfer://progress",
        TransferProgress { id, name, done, total, state, error, note: None, moved: done },
    );
}

/// Map a transfer body's outcome to its single terminal event and clear the
/// cancel flag: Ok(true) → "done", Ok(false) → "cancelled" (still Ok to the
/// caller — cancellation is not an error), Err → "error". Without a job id
/// the result just passes through untouched.
pub(crate) fn finish(
    app: &tauri::AppHandle,
    job_id: Option<&str>,
    name: &str,
    done: u64,
    total: Option<u64>,
    res: Result<bool, String>,
) -> Result<(), String> {
    let Some(id) = job_id else {
        return res.map(|_| ());
    };
    match &res {
        Ok(true) => emit_progress(app, id, name, done, total, "done", None),
        Ok(false) => emit_progress(app, id, name, done, total, "cancelled", None),
        Err(e) => emit_progress(app, id, name, done, total, "error", Some(e)),
    }
    clear(id);
    res.map(|_| ())
}

/// Running byte counter for one transfer job: registers it, throttles
/// `running` events to PROGRESS_STEP, and ends it with one terminal event.
/// Without a job id every call is a cheap no-op (plain blocking command).
pub(crate) struct Progress<'a> {
    /// None only in tests (no app to emit to).
    app: Option<&'a tauri::AppHandle>,
    job: Option<&'a str>,
    name: &'a str,
    pub done: u64,
    pub total: Option<u64>,
    last: u64,
    last_at: Instant,
    /// Part of `done` that was already on disk (resumed or skipped files).
    had: u64,
    note: Option<String>,
}

impl<'a> Progress<'a> {
    pub fn new(app: &'a tauri::AppHandle, job: Option<&'a str>, name: &'a str) -> Self {
        Self { app: Some(app), job, name, done: 0, total: None, last: 0, last_at: Instant::now(), had: 0, note: None }
    }

    /// A counter with no app/job: nothing is emitted, never cancelled.
    #[cfg(test)]
    pub fn detached(name: &'a str) -> Self {
        Self { app: None, job: None, name, done: 0, total: None, last: 0, last_at: Instant::now(), had: 0, note: None }
    }

    /// Same, but with a job id, so cancelling can be tested.
    #[cfg(test)]
    pub fn detached_job(name: &'a str, job: Option<&'a str>) -> Self {
        Self { job, ..Self::detached(name) }
    }

    /// Register the job and emit its first event (call once the total is known).
    pub fn start(&mut self) {
        if let Some(j) = self.job {
            register(j);
        }
        self.emit();
    }

    fn emit(&mut self) {
        self.last = self.done;
        self.last_at = Instant::now();
        if let (Some(app), Some(id)) = (self.app, self.job) {
            let _ = app.emit(
                "transfer://progress",
                TransferProgress {
                    id,
                    name: self.name,
                    done: self.done,
                    total: self.total,
                    state: "running",
                    error: None,
                    note: self.note.as_deref(),
                    moved: self.done.saturating_sub(self.had),
                },
            );
        }
    }

    pub fn job(&self) -> Option<&str> {
        self.job
    }

    /// Say what the job is doing; shown at once.
    pub fn note(&mut self, note: Option<String>) {
        self.note = note;
        self.emit();
    }

    /// Same, but sent with the next progress event (cheap in a loop over
    /// thousands of small files).
    pub fn note_later(&mut self, note: String) {
        self.note = Some(note);
        self.add(0);
    }

    /// Count bytes that are already on disk.
    pub fn already(&mut self, n: u64) {
        self.had += n;
        self.add(n);
    }

    /// Take back bytes counted for a file that has to start over.
    pub fn undo(&mut self, n: u64) {
        self.done = self.done.saturating_sub(n);
        self.had = self.had.min(self.done);
        self.last = self.last.min(self.done);
    }

    pub fn add(&mut self, n: u64) {
        self.done += n;
        if self.done - self.last >= PROGRESS_STEP || self.last_at.elapsed() >= PROGRESS_EVERY {
            self.emit();
        }
    }

    /// Set the counter outright (work whose size is polled, not counted).
    pub fn set(&mut self, n: u64) {
        self.done = n;
        self.last = self.last.min(n);
        self.add(0);
    }

    pub fn cancelled(&self) -> bool {
        self.job.is_some_and(is_cancelled)
    }

    pub fn finish(self, res: Result<bool, String>) -> Result<(), String> {
        match self.app {
            Some(app) => finish(app, self.job, self.name, self.done, self.total, res),
            None => res.map(|_| ()),
        }
    }
}
