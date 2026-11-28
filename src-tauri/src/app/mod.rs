//! App shell: the native menu and the persisted UI state.

pub(crate) mod cli_install;
#[cfg(target_os = "windows")]
pub(crate) mod cli_install_windows;
pub(crate) mod menu;
pub(crate) mod open_request;
pub(crate) mod state;
pub(crate) mod updater;
