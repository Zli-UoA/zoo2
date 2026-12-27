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
    val denied = if (env.visible) session.repo.channelsWithoutAccess.collectChannelState().value else emptySet()
    val records = if (env.visible) remember(session) { session.encryptionRecords() }
        .collectAsState(session.currentEncryptionRecords).value else EncryptionRecords.Loading
    val ciphertext = if (env.visible) session.repo.linkedMessages.channelsWithCiphertext.collectChannelState().value else emptySet()
    val encrypted = remember(session, channels, ciphertext, records) {
        if (records == EncryptionRecords.Loaded) session.encryptedChannelIds(channels) + ciphertext else emptySet()
    }
    val read = remember(channels, memberships, admin, encrypted, denied) { Any() }
    var choices by remember(session) { mutableStateOf<List<Pair<String, String>>>(emptyList()) }
    rememberScreenStore<Any?, Nothing, Any>(session, read.takeIf { records == EncryptionRecords.Loaded }, { setOfNotNull(it) }, {
        choices = withContext(Dispatchers.Default) {
            val joined = memberships.filter { it.text("user_id") == me }.mapTo(mutableSetOf()) { it.text("channel_id") }
            channels.filter {
                val id = it.text("id")
                id !in denied && zapDestination(it, id in joined, me, admin, id in encrypted)
            }.map { it.text("id") to it.text("channel_name") }.sortedBy { it.second }
        }
    }) { _, _ -> }
    SessionTranslation(session) {
        key(session, launch?.requestId) {
            ZapDialog(session.api, env.dark, env.locale, displayName, launch,
                choices.takeIf { records == EncryptionRecords.Loaded }.orEmpty(), visible = env.visible,
                session = session, current = { zap.visible && zap.launch === launch && session.scope.isActive }) {
                if (zap.launch === launch) zap.close()
            }
        }
    }
}
