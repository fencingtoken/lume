//! The app's TS/JS and Java navigation modules, compiled into this example
//! from their source files so the probe runs exactly the code the app ships
//! (lib.rs keeps the modules crate-private), like examples/go_nav_cli.
#[path = "../../src/lang/java/mod.rs"]
pub mod java;
#[path = "../../src/lang/ts/mod.rs"]
pub mod ts;
