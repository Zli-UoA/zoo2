package zoo.android

import androidx.compose.runtime.*
import kotlinx.coroutines.*
import kotlinx.serialization.json.*
import zoo.*
import zoo.android.ui.AdminPage
import zoo.mvi.*

const val slackImports = "/api/admin/slack-imports"

sealed class AdminRead(val path: String) {
    data object Defaults : AdminRead("/api/workspace/default-channels")
    data object Posting : AdminRead("/api/workspace/app-settings")
    data object Timeline : AdminRead("/api/home/settings")
    data object Apps : AdminRead("/api/apps")
    data object Slack : AdminRead(slackImports)
    data object Integrations : AdminRead("/api/integrations/status")
}

data class AdminDisplay(val value: JsonElement) : ReadProjection

object AdminResource : ReadResource<AdminRead, AdminDisplay>(
    "admin-settings",
    object : ReadCodec<AdminDisplay> {
        override val version = 1
        override fun decode(value: JsonElement) = AdminDisplay(value)
        override fun encode(display: AdminDisplay): String = error("Admin settings are never persisted")
    },
    CachePolicy.Excluded("管理権限の失効後に一覧や App の構成を復元しない"),
) {
    override fun path(params: AdminRead) = params.path
}
fun adminError(error: Exception, page: AdminPage) = when ((error as? ApiException)?.status) {
    403 -> "common.errors.forbidden"
    409 -> "common.errors.conflict"
    400 -> if (page == AdminPage.Topics) "themeTopics.invalid" else "common.errors.badRequest"
    else -> "common.writeError"
}
