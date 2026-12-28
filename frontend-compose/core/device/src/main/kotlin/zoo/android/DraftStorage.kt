package zoo.android

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.serialization.json.JsonObject

/** [clearDraftDurably] が消す前の、入力欄の端末の記録。 */
class ClearedDraft(
    val key: String, val draft: String?, val recovered: String?, val pendingSends: Map<String, String>,
)

interface DraftStorage {
    val inputUnflushed: Boolean
    val inputUnflushedState: StateFlow<Boolean>
    val sendingIds: MutableStateFlow<Set<String>>
    fun draftVersion(key: String): Long
    fun readDraft(key: String): String
    fun writeDraft(key: String, text: String)
    fun readChannelDrafts(channelIds: Set<String>): Map<String, String>
    fun clearChannelDrafts(channelIds: Set<String>): Boolean
    fun writePendingSend(id: String, value: JsonObject)
    suspend fun flushInput(): Boolean
    suspend fun writePendingSendDurably(id: String, value: JsonObject): Boolean
    suspend fun clearDraftDurably(
        key: String, pendingSends: Collection<String> = emptyList(), draft: Boolean = true,
    ): Pair<ClearedDraft, Boolean>
    fun putCleared(cleared: ClearedDraft, pendingSends: Set<String> = cleared.pendingSends.keys)
    suspend fun restoreClearedDraft(cleared: ClearedDraft): Boolean
    fun clearSentDraft(key: String, pendingSends: Collection<String>, draft: Boolean)
    fun removePendingSend(id: String)
    fun moveDraftToPendingSend(draftKey: String, id: String, value: JsonObject, version: Long?)
    fun movePendingSendToDraft(id: String, draftKey: String, text: String, recovered: JsonObject? = null)
    fun writeConfirmed(
        drafts: Map<String, String>, recovered: Map<String, JsonObject?>,
        pendingWrites: Map<String, JsonObject>, pendingRemovals: Set<String>,
    )
    fun readRecoveredSend(draftKey: String): JsonObject?
    fun writeRecoveredSend(draftKey: String, value: JsonObject?)
    fun readPendingSend(id: String): JsonObject?
    fun readPendingSends(): Map<String, JsonObject>
    fun readRecentEmojis(): List<String>
    fun writeRecentEmojis(values: List<String>)
}
