fn import_body(name: &str) -> &'static str {
    include_str!("import.sql")
        .split_once(&format!("FUNCTION slack_private.{name}("))
        .expect("Media command")
        .1
        .split("$command$")
        .nth(1)
        .expect("Media command body")
}

pub fn queued_files(restricted: bool) -> &'static str {
    if restricted {
        "SELECT * FROM slack_private.queued_files($1,$2,$3)"
    } else {
        import_body("queued_files")
    }
}
pub fn pin_upload(restricted: bool) -> &'static str {
    if restricted {
        "SELECT * FROM slack_private.pin_upload($1,$2,$3,$4,$5,$6)"
    } else {
        static BODY: std::sync::OnceLock<String> = std::sync::OnceLock::new();
        BODY.get_or_init(|| import_body("pin_upload").replace("false /* embedded */", "true"))
    }
}
pub fn attach(restricted: bool) -> &'static str {
    if restricted {
        "SELECT * FROM slack_private.attach($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)"
    } else {
        static BODY: std::sync::OnceLock<String> = std::sync::OnceLock::new();
        BODY.get_or_init(|| import_body("attach").replace("false /* embedded */", "true"))
    }
}
pub fn move_files(restricted: bool) -> &'static str {
    if restricted {
        "SELECT * FROM slack_private.move_files($1,$2)"
    } else {
        import_body("move_files")
    }
}
