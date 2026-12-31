package zoo.android

import android.content.Context
import androidx.compose.runtime.*
import io.ktor.http.encodeURLPathPart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.isActive
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.*
import zoo.*

private fun Row.stringList(field: String) = array(field).map { (it as JsonPrimitive).content }
private fun Row.zapApp(): ZapApp {
    val app = ZapApp(text("id"), text("name"), text("description"), text("version"),
        flag("consented"), stringList("scopes"), stringList("origins"))
    require(app.id.isNotBlank() && app.name.isNotBlank() && (!app.consented || app.version.isNotBlank()))
    return app
}

internal class AndroidZapSource(
    private val api: RequestApi, private val context: Context, private val session: Session?,
) : ZapSource {
    private suspend fun get(path: String) = (session?.readDisplay(path) ?: api.request(path)).jsonObject

    override suspend fun catalog(cursor: String?, previous: ZapCatalogPage?): ZapCatalogPage {
        val suffix = cursor?.let { "?after=${it.encodeURLPathPart()}" }.orEmpty()
        val response = get("/api/zap$suffix")
        return withContext(Dispatchers.Default) {
            val rows = previous?.items.orEmpty() + response.getValue("items").confirmedRows().map { it.zapApp() }
            ZapCatalogPage(rows.distinctBy { it.id }, response.text("next").takeIf(String::isNotBlank))
        }
    }

    override suspend fun details(id: String): ZapApp {
        val details = get("/api/zap/${id.encodeURLPathPart()}")
        return withContext(Dispatchers.Default) {
            details.zapApp().also { require(it.id == id && it.version.isNotBlank()) }
        }
    }

    override suspend fun consent(app: ZapApp) {
        api.request("/api/zap/${app.id.encodeURLPathPart()}/consent", "POST", obj("version" to app.version))
    }

    override suspend fun run(app: ZapApp, preview: String?): ZapDocument {
        val base = "/api/zap/${app.id.encodeURLPathPart()}"
        // ブリッジは APK の静的ファイル。サーバーが今回許可した版の検証と並行して読み込む。
        val (response, bridge) = DisplayRead.parallel({
            if (preview == null) api.request("$base/run", "POST", obj("version" to app.version)).jsonObject
            else api.request("$base/versions/${preview.encodeURLPathPart()}/preview", "POST").jsonObject
        }, {
            withContext(Dispatchers.IO) {
                context.assets.open("zap-native/zap-bridge.js").bufferedReader().use { it.readText() }
            }
        })
        return withContext(Dispatchers.Default) {
            val bundle = response.getValue("package").jsonObject
            val verified = checkNotNull(ZapWebBundle.parse(bundle))
            val manifest = bundle.nested("manifest")
            ZapDocument(verified, bridge, response.text("web_origin"), manifest.stringList("scopes").toSet(),
                manifest.stringList("origins"))
        }
    }
}

@Composable
fun ZapRoute(
    session: Session, env: Environment, zap: ZapPresentation, usersById: Map<String, Row>,
    channels: List<Row>, memberships: List<Row>,
) {
    if (!zap.visible) return
    val launch = zap.launch
    val me = session.config.userId
    val displayName = usersById[me]?.let(::author).orEmpty()
    val records = if (env.visible) remember(session) { session.encryptionRecords() }
        .collectAsState(session.currentEncryptionRecords).value else EncryptionRecords.Loading
    val ciphertext = if (env.visible) session.repo.linkedMessages.channelsWithCiphertext.collectChannelState().value else emptySet()
    val encrypted = remember(session, channels, ciphertext, records) {
        if (records == EncryptionRecords.Loaded) session.encryptedChannelIds(channels) + ciphertext else emptySet()
    }
    val choices = rememberShareTargets(session, SharePurpose.Zap, records == EncryptionRecords.Loaded,
        channels, memberships, encrypted)?.channels.orEmpty()
    SessionTranslation(session) {
        key(session, launch?.requestId) {
            ZapDialog(session.api, env.dark, env.locale, displayName, launch,
                choices, visible = env.visible,
                session = session, current = { zap.visible && zap.launch === launch && session.scope.isActive }) {
                if (zap.launch === launch) zap.close()
            }
        }
    }
}
