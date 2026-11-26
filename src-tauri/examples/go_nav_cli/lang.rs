//! The app's Go navigation module, compiled into this example from its source
//! files so the CLI calls exactly the code the app ships (lib.rs keeps the
//! module crate-private). New native commands added to lang/go/mod.rs become
//! callable here; register them in main.rs COMMANDS.
#[path = "../../src/lang/go/mod.rs"]
pub mod go;
