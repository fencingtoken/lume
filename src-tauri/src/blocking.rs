//! Runs the synchronous bodies of IPC commands on the blocking thread pool.
//!
//! Several commands do genuinely blocking work: reading files, walking a
//! workspace for content search, or scanning a git repository's history. Tauri
//! executes `async` command bodies on its async runtime, so running such work
//! inline would occupy a runtime worker thread and stall every other IPC call
//! for the duration of the search or walk. The helpers here hand that work to
//! the runtime's dedicated blocking pool (the same `spawn_blocking` pool Tauri
//! uses internally, so no extra threads are created) and flatten the join error
//! back into the command's `Result<_, String>` channel, keeping the renderer
//! contract unchanged.

/// Await `work` executed on the Tauri blocking thread pool.
///
/// `work` is the command's synchronous implementation; its own error is
/// returned untouched. A panicked or cancelled task becomes a friendly string
/// instead of a rejected IPC promise without a message.
pub(crate) async fn run<T, F>(work: F) -> Result<T, String>
where
    F: FnOnce() -> Result<T, String> + Send + 'static,
    T: Send + 'static,
{
    match tauri::async_runtime::spawn_blocking(work).await {
        Ok(result) => result,
        Err(error) => Err(format!("The background task failed unexpectedly ({error})")),
    }
}
