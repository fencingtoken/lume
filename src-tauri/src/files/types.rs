//! Serializable file payloads shared by the file command modules.
//!
//! Field names and serde attributes cross the Tauri IPC boundary, so they are
//! part of the renderer contract and must stay stable.

use serde::Serialize;

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct FileNode {
    pub name: String,
    pub path: String,
    pub rel_path: String,
    pub kind: String,
    pub size: u64,
    pub is_symlink: bool,
    pub hidden: bool,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct BinaryFile {
    pub path: String,
    pub name: String,
    pub size: u64,
    pub mime: String,
    pub data_base64: String,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct FileContent {
    pub path: String,
    pub name: String,
    pub rel_path: String,
    pub kind: String,
    pub content: Option<String>,
    pub encoding: String,
    pub size: u64,
    pub truncated: bool,
    pub eol: String,
    pub lines: u32,
    pub mtime: i64,
}

/// Line counts of two texts, computed natively (fs_diff_stats).
#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct DiffStats {
    pub additions: u32,
    pub deletions: u32,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct WriteResult {
    pub path: String,
    pub mtime: i64,
    pub size: u64,
}
