package zoo.android

import java.io.File

/** ファイルの受け渡し先は操作を始めたウィンドウに固定する。 */
interface AttachmentActions {
    suspend fun saveFile(bytes: ByteArray, name: String, type: String)
    fun open(url: String)
    fun toast(text: String)
    suspend fun downloadAttachment(url: String, name: String)
    suspend fun saveToDownloads(bytes: ByteArray, name: String, type: String)
    suspend fun saveToDownloads(source: File, name: String, type: String)
    suspend fun shareFile(bytes: ByteArray, name: String, type: String)
    suspend fun shareFile(source: File, name: String, type: String)
    suspend fun previewFile(bytes: ByteArray, name: String, type: String)
}
