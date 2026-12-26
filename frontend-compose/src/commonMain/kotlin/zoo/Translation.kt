package zoo

enum class DraftTarget(val lang: String, val fallback: String, val form: String? = null) {
    Polite("ja", "日本語", "polite"),
    Plain("ja", "日本語", "plain"),
    English("en", "英語"),
    Simplified("zh-hans", "簡体字中国語"),
    Traditional("zh-hant", "繁体字中国語"),
    Korean("ko", "韓国語"),
}
