#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    tab_slimmer_lib::run(tauri::generate_context!());
}
