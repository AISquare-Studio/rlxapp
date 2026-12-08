// Prevents an extra console window on Windows in release builds. Do not remove.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // `rlx mcp`: the agents' dashboard tools over stdio; no window, no Tauri runtime.
    if rlxapp_lib::is_mcp(&std::env::args_os().collect::<Vec<_>>()) {
        std::process::exit(rlxapp_lib::mcp::main());
    }
    rlxapp_lib::run()
}
