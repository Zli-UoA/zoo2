package zoo.android

import zoo.*
import zoo.android.ui.*

/** 送信中の表示も、同期した行と同じ名前・絵文字・時刻の変換を通す。 */
fun interface PendingEntryMapper {
    fun entry(row: Row, users: Map<String, Row>, attachments: List<Row>, allowPreview: Boolean): TimelineItem

    fun sending(
        app: Session, id: String, text: String, createdAt: String, sent: List<AttachmentDraft>,
        sensitivePreview: Boolean, encrypted: Boolean = false, visibility: String? = null,
        quote: TimelineQuote? = null,
    ): TimelineItem {
        val uploaded = sent.map { requireNotNull(it.uploaded) }
        val authorId = app.config.userId
        val author = app.repo.users.displayRows.value.firstOrNull { it.text("id") == authorId }
        val row = obj(
            "id" to id, "user_id" to authorId, "content" to text, "created_at" to createdAt,
            "visibility" to visibility,
        )
        val attachments = sent.zip(uploaded) { draft, upload ->
            obj("id" to upload.text("id"), "file_name" to draft.name,
                "content_type" to draft.type.takeUnless { encrypted }, "is_sensitive" to (draft.sensitive || sensitivePreview),
                "width" to draft.bitmap?.width, "height" to draft.bitmap?.height)
        }
        val localImages = sent.zip(uploaded).associate { (draft, upload) -> upload.text("id") to draft.bitmap }
        val preview = entry(row, mapOf(authorId to (author ?: obj("display_name" to app.t("members.you")))),
            attachments, allowPreview = !encrypted)
        return preview.copy(
            delivery = EntryDelivery.Sending, editable = false, canReact = false, canRepost = false,
            media = preview.media.map { it.copy(localImage = localImages[it.key]) },
            quote = quote,
        )
    }
}
