package zoo.android

import android.content.Context
import androidx.compose.runtime.*
import io.ktor.http.encodeURLPathPart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.isActive
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonPrimitive
import zoo.*

private fun Row.stringList(field: String) = array(field).map { (it as JsonPrimitive).content }
private fun Row.zapApp() = ZapApp(text("id"), text("name"), text("description"), text("version"),
    flag("consented"), stringList("scopes"), stringList("origins"))

internal class AndroidZapSource(private val api: ZooApi, private val context: Context) : ZapSource {
    override suspend fun catalog(cursor: String?, previous: ZapCatalogPage?): ZapCatalogPage {
        val suffix = cursor?.let { "?after=${it.encodeURLPathPart()}" }.orEmpty()
        val response = api.request("/api/zap$suffix") as Row
        return withContext(Dispatchers.Default) {
            val rows = previous?.items.orEmpty() + response.array("items").rows().map { it.zapApp() }
            ZapCatalogPage(rows.distinctBy { it.id }, response.text("next").takeIf(String::isNotBlank))
        }
    }

    override suspend fun details(id: String): ZapApp =
        (api.request("/api/zap/${id.encodeURLPathPart()}") as Row).zapApp()

    override suspend fun consent(app: ZapApp) {
        api.request("/api/zap/${app.id.encodeURLPathPart()}/consent", "POST", obj("version" to app.version))
    }

    override suspend fun run(app: ZapApp, preview: String?): ZapDocument {
        val base = "/api/zap/${app.id.encodeURLPathPart()}"
        val response = if (preview == null) api.request("$base/run", "POST", obj("version" to app.version)) as Row
            else api.request("$base/versions/${preview.encodeURLPathPart()}/preview", "POST") as Row
        val bundle = response["package"] as Row
        val verified = withContext(Dispatchers.Default) { checkNotNull(ZapWebBundle.parse(bundle)) }
        val bridge = withContext(Dispatchers.IO) {
            context.assets.open("zap-native/zap-bridge.js").bufferedReader().use { it.readText() }
        }
        val manifest = bundle.nested("manifest")
        return ZapDocument(verified, bridge, response.text("web_origin"), manifest.stringList("scopes").toSet(),
            manifest.stringList("origins"))
    }
}

internal fun zapDestination(
    channel: Row, joined: Boolean, user: String, admin: Boolean, encrypted: Boolean,
): Boolean = !channel.isDmChannel() && channel.channelPolicy(user, admin, encrypted).run {
    allowsForwarding && canPost(joined)
}

@Composable
internal fun ZapRoute(
    session: Session, env: Environment, zap: ZapPresentation, usersById: Map<String, Row>,
    channels: List<Row>, memberships: List<Row>,
) {
    if (!zap.visible) return
    val launch = zap.launch
    val me = session.config.userId
    val admin = session.canAdminister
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
