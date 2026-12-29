package zoo

import android.content.Context

/** 保存済みの暗号文を、指定したアカウントの端末鍵で読む。通信や新しい鍵の作成はしない。 */
fun interface CachedMessageDecoder {
    fun read(context: Context, server: String, userId: String, messages: List<Row>): Map<Row, DecryptedBody>
}
