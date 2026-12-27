package zoo.android

import zoo.Row
import zoo.array
import zoo.nested
import zoo.rows

/**
 * メッセージ行の添付・リアクションは、サーバーの表示用 VIEW が行の `display_data` に同じトランザクションで書く。
 * チャンネル全件の `attachments` / `message_reactions` Shape は購読しない（Web と同じ）。
 */
internal fun displayAttachments(row: Row): List<Row> = row.nested("display_data").array("attachments").rows()

/** Keep federated keys so the chip can draw them and allow removal of an owned reaction. */
internal fun displayReactions(row: Row): List<Row> =
    row.nested("display_data").array("reactions").rows()
