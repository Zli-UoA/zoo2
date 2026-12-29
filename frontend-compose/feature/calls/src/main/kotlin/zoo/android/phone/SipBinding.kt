package zoo.android

import androidx.compose.runtime.*
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import kotlinx.coroutines.flow.flowOn
import kotlinx.coroutines.flow.mapNotNull
import kotlinx.coroutines.isActive
import kotlinx.serialization.json.*
import zoo.*
import zoo.android.phone.*
import zoo.android.ui.TopPage
import zoo.android.ui.LocalPageActive
import zoo.phone.PhoneController
import zoo.phone.SipLines

private fun Row.sipLine() = SipLine(
    text("id"), flag("shared"), text("name"), text("phone_number"), text("websocket_path"),
    text("sip_domain"), text("username"), array("member_ids").map { it.jsonPrimitive.content },
    array("phones").rows().map { SipContact(it.text("name"), it.text("extension"), it.text("id").ifBlank { null }) },
    flag("can_connect"), flag("can_manage"),
)

internal fun sipDirectory(
    lines: List<Row>, users: List<Row>, shared: Boolean, enabled: Boolean = true, current: () -> Boolean = { true },
): SipDirectory {
    val visible = lines.asSequence().filter {
        if (shared) it.flag("shared") && it.flag("can_manage") else !it.flag("shared") || it.flag("can_connect")
    }.map { it.sipLine() }.toList()
    val members = if (!shared) emptyMap() else users.asSequence()
        .filterNot { it.flag("is_bot") || it.flag("is_deactivated") }
        .associate { it.text("id") to author(it) }
    return SipDirectory(visible, members, enabled, current)
}

/** 共有回線は利用者名簿と組にする。削除と管理権限の変更は名簿の到着より優先する。 */
internal class SipDirectories(private val shared: Boolean) {
    private class Input(val lines: SipLines, val users: List<Row>)
    private var displayed: DisplayFrame<Input>? = null

    @Synchronized fun prepare(
        lines: DisplaySources<SipLines>, people: DisplaySources<List<Row>>?,
        current: () -> Boolean,
    ): SipDirectory? {
        val inputs = if (shared) lines.and(checkNotNull(people), ::Input)
            else lines.map { Input(it, emptyList()) }
        if (!inputs.valid() || !current()) return null
        val selected = inputs.select(displayed)
        if (selected == null) {
            if (inputs.denied) displayed = null
            return null
        }
        val input = selected.value
        val confirmed = lines.current
        val visible = if (confirmed != null && input.lines !== confirmed) {
            val permitted = confirmed.rows.filter { it.flag("can_manage") }.mapTo(hashSetOf()) { it.text("id") }
            input.lines.rows.filter { it.text("id") in permitted }
        } else input.lines.rows
        val directory = sipDirectory(visible, input.users, shared, confirmed?.enabled ?: input.lines.enabled) {
            selected.origin == DisplayOrigin.Current && inputs.current === input && inputs.valid() && current()
        }
        if (!inputs.valid() || !current()) return null
        displayed = if (visible === input.lines.rows) selected else DisplayFrame(
            Input(SipLines(directory.enabled == true, visible), input.users), selected.origin,
        )
        return directory
    }
}

private fun SipSubmission.body() = with(line) {
    obj("name" to name.trim(), "shared" to shared, "websocket_path" to path,
        "sip_domain" to domain, "username" to username, "password" to password, "phone_number" to number,
        "member_ids" to JsonArray(members.map(::JsonPrimitive)), "phones" to JsonArray(phones.map { phone ->
            buildJsonObject {
                phone.id?.let { put("id", it) }
                put("name", phone.name)
                put("extension", phone.extension)
            }
        }))
}

private fun PhoneController.performSip(
    shared: Boolean, intent: SipIntent, done: () -> Unit, back: () -> Unit, navigate: (TopPage) -> Unit,
) {
    fun current(id: String) = lines.firstOrNull { it.text("id") == id }
    fun writable(id: String?) = enabled && !loading && !loadError && !writing &&
        (id == null || current(id)?.let { it.flag("shared") == shared && it.flag("can_manage") } == true)
    when (intent) {
        is SipIntent.Navigate -> intent.page?.let(navigate) ?: back()
        is SipIntent.Save -> if (writable(intent.input.line.id)) save(intent.input.line.id, intent.input.body(), done)
        is SipIntent.Confirm -> if (writable(intent.id)) remove(intent.id, done)
        is SipIntent.Connect -> if (current(intent.id)?.flag("can_connect") == true) connectSip(intent.id)
        is SipIntent.Disconnect -> if (registration.lineId == intent.id) disconnectSip()
        is SipIntent.Dial -> {
            val row = current(intent.id) ?: return
            if (registration.lineId == intent.id && row.flag("can_connect") &&
                (!intent.contact || row.array("phones").rows().any { it.text("extension") == intent.number }))
                dialSip(intent.number)
        }
        else -> Unit
    }
}

internal class SipBinding(val state: SipState, val send: (SipIntent) -> Unit)

@Composable
internal fun rememberSipBinding(
    app: Session, controller: PhoneController, users: DisplaySources<List<Row>>?, shared: Boolean,
    back: () -> Unit, navigate: (TopPage) -> Unit,
): SipBinding {
    val scope = rememberCoroutineScope()
    val owner = LocalLifecycleOwner.current
    val lifecycle by owner.lifecycle.currentStateFlow.collectAsState()
    val active by rememberUpdatedState(LocalPageActive.current)
    val visible = active && lifecycle.isAtLeast(Lifecycle.State.STARTED) && app.env.visible
    val input = with(controller) {
        SipFrame(visible, app.env.online, enabled, loading, loadError, writing, writeError, busy,
            call != null, registration, sipConnectionError, app.networkRevision,
            lineSources.denied || shared && users?.denied == true)
    }
    val people by rememberUpdatedState(users)
    val goBack by rememberUpdatedState(back)
    val open by rememberUpdatedState(navigate)
    fun valid() = active && controller.isOpen && app.scope.isActive && app.env.visible &&
        owner.lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED) && (!shared || app.canAdminister)
    val store = remember(app, controller, shared, owner) {
        val directories = SipDirectories(shared)
        SipStore(scope, shared, input, directory = {
            snapshotFlow { Triple(controller.lineSources, if (shared) people else null, app.networkRevision) }
                .mapNotNull { (lines, members, connection) ->
                    // 回線の有効性は prepare が元の履歴で照合する。別スレッドで作った包みの参照は使わない。
                    directories.prepare(lines, members) {
                        app.networkRevision == connection && (!shared || people === members)
                    }
                }
                .flowOn(phoneDisplayDispatcher)
        }, refresh = {
            if (valid() && app.env.online) controller.readLinesForScreen()
        }) { intent, done ->
            if (valid() && (app.env.online || intent is SipIntent.Navigate || intent is SipIntent.Disconnect))
                controller.performSip(shared, intent, done, goBack, open)
        }
    }
    DisposableEffect(store) { onDispose { store.close() } }
    SideEffect { store.display(input) }
    val published by key(store) { store.state.collectAsState() }
    val state = published.display(input)
    val visit = state.visit
    val operation = state.operation
    return SipBinding(state) { intent ->
        if (valid()) store.dispatch(SipCommand(visit, operation, intent))
    }
}
