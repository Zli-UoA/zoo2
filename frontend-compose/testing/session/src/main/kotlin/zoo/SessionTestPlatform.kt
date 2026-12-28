package zoo

import kotlinx.serialization.json.jsonObject

class SessionTestPlatform : Platform {
    override var messageTranslationEnabled = false
    override var messageEncryption: MessageEncryption? = null
    var channelCache: String? = null
    val cache = mutableMapOf<String, String>()
    val exits = mutableListOf<Row>()
    private var sequence = 0

    /** 認証ヘッダーを得る間に起きること（テストで、待つ間の状態の変化を再現する）。 */
    var onHeaders: suspend () -> Unit = {}

    override suspend fun headers(): Map<String, String> {
        onHeaders()
        return mapOf("X-Dev-User" to "alice")
    }

    override suspend fun readCache(key: String): String? = if (":channels:" in key) channelCache else cache[key]

    /** 端末の暗号化の記録を読めない場合を再現する。 */
    var historyUnreadable = false

    override suspend fun readEncryptionHistory(key: String): String? {
        if (historyUnreadable) error("history unreadable")
        return readCache(key)
    }

    override suspend fun writeCache(key: String, value: String) { cache[key] = value }

    override fun uuid() = "id-${++sequence}"

    var timestamp = "2026-01-02T09:00:00Z"

    override fun now() = timestamp

    override fun navigate(path: String) {}

    override fun translate(key: String, args: Map<String, String>) = key

    override fun action(name: String) {}

    override fun time(timestamp: String) = timestamp

    override fun day(timestamp: String) = timestamp.take(10)

    override suspend fun invoke(name: String, payload: String): String {
        if (name == "bubbleExit") exits += json.parseToJsonElement(payload).jsonObject
        return "{}"
    }
}
