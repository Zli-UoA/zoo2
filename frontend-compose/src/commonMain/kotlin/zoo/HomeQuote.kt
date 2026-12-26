package zoo

/** The server rechecks access and the original audience at submission time. */
fun canQuoteHomePost(post: Row): Boolean {
    val id = post.text("id")
    if (!post.flag("apub") || post.text("visibility") !in setOf("public", "unlisted") ||
        id.isBlank() || id.encodeToByteArray().size > 2048 || '\u0000' in id
    ) return false
    if (!post.flag("remote")) return true
    if (id.any { it.isWhitespace() || it.isISOControl() || it == '<' || it == '>' }) return false
    val url = publicUrl(id) ?: return false
    return url.protocol.name == "https" && url.port == 443 && url.toString().encodeToByteArray().size <= 2048
}
