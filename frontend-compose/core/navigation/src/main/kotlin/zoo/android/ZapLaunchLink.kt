package zoo.android

import android.net.Uri
import androidx.compose.runtime.getValue
import androidx.compose.runtime.setValue
import java.util.UUID
import kotlinx.coroutines.flow.first

data class ZapLaunchLink(
    val appId: String,
    val page: String?,
    val preview: String? = null,
    // 同じ URL の再受信でも、現在のページ履歴を破棄して指定ページを開く。
    val requestId: UUID = UUID.randomUUID(),
) {
    companion object {
        fun parse(incoming: Uri, workspace: Uri): ZapLaunchLink? {
            val link = if (incoming.scheme == "zoo2-zap" && incoming.host == "open") {
                Uri.parse(incoming.getQueryParameter("url") ?: return null)
            } else incoming
            if (!matchesOrigin(link, workspace)) return null
            return parsePath(link)
        }

        fun webGuide(incoming: Uri, trustedWebHost: String): Uri? =
            incoming.takeIf {
                it.scheme == "https" && it.host?.equals(trustedWebHost, ignoreCase = true) == true && parsePath(it) != null
            }

        private fun matchesOrigin(link: Uri, origin: Uri): Boolean =
            link.scheme == "https" && origin.scheme == "https" &&
                link.host?.equals(origin.host, ignoreCase = true) == true &&
                (if (link.port == -1) 443 else link.port) == (if (origin.port == -1) 443 else origin.port)

        private fun parsePath(link: Uri): ZapLaunchLink? {
            if (link.userInfo != null || link.pathSegments.size != 2 || link.pathSegments.first() != "zap") return null
            val app = link.pathSegments[1]
            if (!app.matches(Regex("[a-fA-F0-9-]{36}"))) return null
            val preview = link.getQueryParameter("preview")
            if (preview != null && !preview.matches(Regex("[a-fA-F0-9-]{36}"))) return null
            return ZapLaunchLink(app.lowercase(), link.getQueryParameter("page")?.takeIf { it.length <= 2048 }, preview?.lowercase())
        }
    }
}
