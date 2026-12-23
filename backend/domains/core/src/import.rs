//! Core の取り込みコマンド。専用ロールと旧構成で同じ SQL 本体を使う。
//! 選択は専用プロセスの起動時だけ行い、権限エラー時の切り替えはしない。
use std::sync::{
    OnceLock,
    atomic::{AtomicBool, Ordering},
};

static RESTRICTED: AtomicBool = AtomicBool::new(false);

pub fn restricted() -> bool {
    RESTRICTED.load(Ordering::Acquire)
}

pub fn use_restricted_role() {
    RESTRICTED.store(true, Ordering::Release);
}

macro_rules! commands {
    ($($name:ident ($args:literal)),* $(,)?) => {
        $(pub fn $name()->&'static str {
            if RESTRICTED.load(Ordering::Acquire) {
                return concat!("SELECT * FROM slack_private.",stringify!($name),"(",$args,")");
            }
            static BODY: OnceLock<String>=OnceLock::new();
            BODY.get_or_init(|| {
                include_str!("import.sql")
                    .split_once(concat!("FUNCTION slack_private.",stringify!($name),"(")).unwrap()
                    .1.split_once("$command$").unwrap().1.split_once("$command$").unwrap().0.trim().replace("false /* embedded */","true")
            })
        })*
        #[cfg(test)]
        #[test]
        fn all_commands_have_an_embedded_body(){
            $(assert!(!$name().is_empty());)*
        }
    }
}

commands! {
    lookup_message("$1,$2,$3,$4,$5"),
    recheck_candidates("$1,$2,$3,$4"),
    lookup_page("$1,$2,$3,$4"),
    profile("$1,$2,$3,$4,$5,$6"),
    placeholder("$1,$2,$3,$4,$5,$6,$7"),
    mark_channel("$1,$2"),
    join_member("$1,$2,$3,$4"),
    remove_history("$1,$2,$3,$4"),
    saved_message("$1,$2,$3,$4,$5"),
    read_zip("$1,$2,$3"),
    finish_zip("$1,$2,$3,$4,$5"),
    pin_zip("$1,$2,$3,$4,$5"),
    create_channel("$1,$2,$3,$4,$5,$6,$7,$8,$9,$10"),
    join_creator("$1,$2"),
    react("$1,$2,$3,$4,$5,$6,$7,$8"),
    apply_message("$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15"),
    forwards("$1,$2,$3,$4,$5,$6,$7"),
    restore_replies("$1,$2,$3,$4,$5,$6"),
    add_name("$1,$2,$3"),
    remove_name("$1,$2,$3"),
    pin_message("$1"),
    pin_sync("$1,$2"),
    read_sync("$1,$2,$3"),
    unreact("$1,$2,$3,$4,$5,$6"),
    remove_message("$1,$2,$3,$4"),
    fill_forwards("$1,$2,$3,$4,$5"),
    advance_version("$1,$2,$3,$4,$5,$6,$7"),
    fill_edited("$1,$2,$3,$4,$5,$6,$7"),
    edit_message("$1,$2,$3,$4,$5,$6,$7,$8"),
    pin_moves("$1"),
    move_messages("$1,$2"),
    merge_reactions("$1,$2"),
    move_reactions("$1,$2"),
    move_reads("$1,$2"),
    transfer_members("$1,$2"),
    move_owner("$1,$2"),
    move_posts("$1,$2"),
    move_replies("$1,$2"),
    move_batch("$1,$2,$3"),
    pin_mentions("$1,$2,$3"),
    rewrite_mentions("$1,$2,$3,$4,$5,$6,$7"),
    pin_encryption("$1"),
    pin_user("$1"),
    pin_users("$1"),
    archive_channels("$1,$2,$3,$4"),
    join_archived("$1,$2,$3,$4"),
    set_owner("$1,$2,$3"),
    pin_owners("$1"),
}
