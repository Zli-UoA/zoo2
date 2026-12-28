package zoo.android

import androidx.compose.runtime.getValue
import androidx.compose.runtime.setValue

/** 応答待ちのピン留め・解除。応答が届くまで、確定した一覧の上に重ねて表示する。`id` は操作ごとに一意。 */
data class PendingPin(val id: Long, val channelId: String, val pinned: Boolean)
