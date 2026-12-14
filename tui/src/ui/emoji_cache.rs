//! 絵文字カタログの保存。再起動しても前回の一覧と ETag を使い、無条件の取得を待たずに済ませる。
//! 接続先とユーザーが違う保存は使わない。壊れた・読めない保存は無視する。
use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
};

use serde::{Deserialize, Serialize};

#[derive(Debug, Default, Serialize, Deserialize)]
pub struct Snapshot {
    pub server: String,
    pub user: String,
    pub etag: Option<String>,
    /// 最後に確認した時刻（Unix 秒）。
    pub checked_at: i64,
    pub custom: Vec<String>,
    pub shortcodes: HashMap<String, String>,
}

pub fn path(dir: &Path) -> PathBuf {
    dir.join("emoji-catalog.json")
}

pub fn load(path: &Path, server: &str, user: &str) -> Option<Snapshot> {
    let snapshot: Snapshot = serde_json::from_slice(&std::fs::read(path).ok()?).ok()?;
    (snapshot.server == server && snapshot.user == user).then_some(snapshot)
}

pub fn save(path: &Path, snapshot: &Snapshot) {
    let Ok(bytes) = serde_json::to_vec(snapshot) else {
        return;
    };
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let temporary = path.with_extension("json.tmp");
    if std::fs::write(&temporary, bytes).is_ok() && std::fs::rename(&temporary, path).is_err() {
        let _ = std::fs::remove_file(&temporary);
    }
}

pub fn custom_set(snapshot: &Snapshot) -> HashSet<String> {
    snapshot.custom.iter().cloned().collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn restores_only_for_the_same_server_and_user() {
        let dir = std::env::temp_dir().join(format!("zoo2-emoji-cache-{}", std::process::id()));
        let file = path(&dir);
        save(
            &file,
            &Snapshot {
                server: "https://a".into(),
                user: "u1".into(),
                etag: Some("\"v1\"".into()),
                checked_at: 10,
                custom: vec!["cat".into()],
                shortcodes: HashMap::new(),
            },
        );
        let saved = load(&file, "https://a", "u1").unwrap();
        assert_eq!(saved.etag.as_deref(), Some("\"v1\""));
        assert!(custom_set(&saved).contains("cat"));
        assert!(load(&file, "https://a", "u2").is_none());
        assert!(load(&file, "https://b", "u1").is_none());
        let _ = std::fs::remove_dir_all(dir);
    }
}
