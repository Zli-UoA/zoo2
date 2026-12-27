package zoo.android

import androidx.compose.runtime.*
import io.ktor.http.encodeURLParameter
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.collectLatest
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonPrimitive
import zoo.*
import zoo.android.ui.AndroidColors
import zoo.crypto.*
import zoo.crypto.ffi.PasskeySlot
import zoo.crypto.ffi.SetupSession

/** 取得中に画面が破棄され、呼び出し元へ戻れなかった場合も、新しく取得した鍵を閉じる。 */
internal class EncryptionKeys<T : AutoCloseable> : AutoCloseable {
    private var current: T? = null
    val key: T get() = checkNotNull(current)

    suspend fun <R> acquire(
        dispatcher: CoroutineDispatcher, create: suspend () -> Pair<T, R>,
    ): R {
        var opened: T? = null
        try {
            val result = withContext(dispatcher) { create().also { opened = it.first } }
            currentCoroutineContext().ensureActive()
            close()
            current = result.first
            opened = null
            return result.second
        } finally { opened?.close() }
    }

    override fun close() {
        val previous = current
        current = null
        previous?.close()
    }
}

// 鍵の処理を IO で実行していても Credential Manager は所有する Activity の Main から開く。
private class ActivityPasskeyClient(private val client: PasskeyClient) : PasskeyClient {
    override suspend fun prfForNewSlot(rpId: String, prfSalt: ByteArray) =
        onActivity { client.prfForNewSlot(rpId, prfSalt) }
    override suspend fun prfForUnlock(rpId: String, slots: List<PasskeySlot>) =
        onActivity { client.prfForUnlock(rpId, slots) }

    private suspend fun onActivity(block: suspend () -> PrfResult): PrfResult {
        var result: PrfResult? = null
        try { return withContext(Dispatchers.Main.immediate) { block().also { result = it } } }
        catch (failure: Throwable) { result?.prfOutput?.fill(0); throw failure }
    }
}

internal fun verificationPeers(
    me: String, channels: List<Row>, members: List<Row>, users: List<Row>, denied: Set<String>,
): List<Pair<String, String>> {
    val encrypted = channels.filter { it.flag("encrypted") && !it.present("deleted_at") && it.text("id") !in denied }
        .mapTo(mutableSetOf()) { it.text("id") }
    val joined = members.filter { it.text("user_id") == me }.mapTo(mutableSetOf()) { it.text("channel_id") }
    val names = users.associateBy { it.text("id") }
    return members.asSequence().filter { it.text("channel_id") in encrypted && it.text("channel_id") in joined }
        .map { it.text("user_id") }.filter { it.isNotBlank() && it != me }.distinct()
        .map { id -> id to (names[id]?.let(::author)?.ifBlank { null } ?: id) }.sortedBy { it.second }.toList()
}

internal class AndroidEncryptionOperations(
    private val session: Session, private val platform: AndroidPlatform,
    private val manager: E2eeDeviceManager, private val ready: CryptoStore?,
    private val screen: ActivityActions?,
) : EncryptionOperations {
    private val keys = EncryptionKeys<SetupSession>()
    private var revision: Long? = null

    private fun ensureCurrent() {
        check(session.scope.isActive && platform.e2ee === manager && ready != null && manager.readyStore.value === ready)
    }

    override fun close() = keys.close()

    private suspend fun load(): EncryptionSummary {
        val status = when (withContext(Dispatchers.IO) { manager.setup?.loadStatus() }) {
            E2eeStatus.NotSetUp -> KeyStatus.NotSetUp
            is E2eeStatus.Locked -> KeyStatus.Locked
            is E2eeStatus.Unlocked -> KeyStatus.Unlocked
            null -> null
        }
        ensureCurrent()
        val loaded = session.api.request("/api/e2ee/devices").rows()
        val me = session.config.userId
        val signatures = session.api.request("/api/e2ee/keys/query", "POST", obj("user_ids" to JsonArray(listOf(JsonPrimitive(me)))))
        return withContext(Dispatchers.Default) {
            val unsigned = unsignedDevices(signatures as? Row ?: obj(), me, loaded.map { it.text("device_id") })
            EncryptionSummary(status, loaded.map { row ->
                val id = row.text("device_id")
                fun date(field: String, key: String) = row.text(field).takeIf(String::isNotBlank)?.let {
                    session.t(key, "date" to "${platform.day(it)} ${platform.time(it)}")
                }
                val details = listOfNotNull(
                    session.t("e2ee.devices.unsigned").takeIf { id in unsigned },
                    date("created_at", "e2ee.devices.created"), date("last_seen_at", "e2ee.devices.lastSeen"), id,
                ).joinToString(" · ")
                EncryptionDevice(id, row.text("display_name"), details)
            })
        }
    }

    override suspend fun perform(command: EncryptionCommand): EncryptionResult {
        ensureCurrent()
        val setup = manager.setup
        suspend fun authenticate(): String {
            val token = checkNotNull(screen?.reauth).reauthenticate()
            ensureCurrent()
            return token
        }
        fun passkey(): UnlockMethod.Passkey {
            val key = checkNotNull(screen?.passkey)
            return UnlockMethod.Passkey(ActivityPasskeyClient(key.client), key.rpId)
        }
        try {
            val result = when (command) {
                EncryptionCommand.Load -> withTimeoutOrNull(30_000) { EncryptionResult.Loaded(load()) } ?: EncryptionResult.Failed
                EncryptionCommand.Begin -> keys.acquire(Dispatchers.IO) {
                    val started = checkNotNull(setup).begin()
                    started.session to EncryptionResult.Started(started.recoveryKey)
                }
                EncryptionCommand.AddPasskey -> {
                    val method = passkey()
                    withContext(Dispatchers.IO) { checkNotNull(setup).addSetupPasskey(keys.key, method.client, method.rpId, null) }
                    EncryptionResult.PasskeyAdded
                }
                EncryptionCommand.Complete, EncryptionCommand.Continue -> {
                    val token = authenticate()
                    withContext(Dispatchers.IO) {
                        if (command == EncryptionCommand.Complete) checkNotNull(setup).completeSetup(keys.key, token)
                        else checkNotNull(setup).saveRemaining(keys.key, revision, token)
                    }
                    keys.close()
                    EncryptionResult.Refresh
                }
                is EncryptionCommand.Unlock, EncryptionCommand.UnlockPasskey -> {
                    val method = if (command is EncryptionCommand.Unlock) UnlockMethod.Recovery(command.text) else passkey()
                    val pending = keys.acquire(Dispatchers.IO) {
                        val unlocked = checkNotNull(setup).unlock(method)
                        unlocked.session to (unlocked.needsReauth to unlocked.secretsRevision)
                    }
                    revision = pending.second
                    if (pending.first) EncryptionResult.Reauthenticate
                    else { keys.close(); EncryptionResult.Refresh }
                }
                EncryptionCommand.Backup -> when (withContext(Dispatchers.IO) { checkNotNull(setup).uploadKeyBackup() }) {
                    is BackupUploadResult.Done -> EncryptionResult.Done
                    else -> EncryptionResult.Failed
                }
                EncryptionCommand.Restore -> {
                    withContext(Dispatchers.IO) { checkNotNull(setup).importKeyBackup(reloadCompletedVersion = true) }
                    EncryptionResult.Done
                }
                is EncryptionCommand.Verify -> {
                    val repo = session.repo
                    val channels = checkNotNull(repo.channels.synchronizedRows.value)
                    val members = checkNotNull(repo.members.synchronizedRows.value)
                    val denied = repo.channelsWithoutAccess.value
                    val peers = withContext(Dispatchers.Default) {
                        verificationPeers(session.config.userId, channels, members, emptyList(), denied)
                    }
                    ensureCurrent()
                    check(channels === repo.channels.synchronizedRows.value && members === repo.members.synchronizedRows.value &&
                        denied === repo.channelsWithoutAccess.value && peers.any { it.first == command.user })
                    checkNotNull(manager.sas).request(command.user)
                    EncryptionResult.Done
                }
                is EncryptionCommand.Rename -> {
                    session.api.request("/api/e2ee/devices/${command.device.id.encodeURLParameter()}", "PATCH",
                        obj("display_name" to command.name), beforeSend = ::ensureCurrent)
                    EncryptionResult.Refresh
                }
                is EncryptionCommand.Delete -> {
                    session.api.request("/api/e2ee/devices/${command.device.id.encodeURLParameter()}", "DELETE", beforeSend = {
                        ensureCurrent()
                        check(manager.currentDeviceId != null && manager.currentDeviceId != command.device.id)
                    })
                    EncryptionResult.Refresh
                }
            }
            ensureCurrent()
            return result
        } catch (_: E2eeSetupException.Conflict) {
            keys.close()
            return EncryptionResult.Conflict
        }
    }
}

@Composable
internal fun rememberEncryptionPeers(session: Session, active: Boolean): List<Pair<String, String>> {
    var peers by remember(session) { mutableStateOf<List<Pair<String, String>>>(emptyList()) }
    rememberScreenStore<Boolean, Nothing, Unit>(session, active, { if (it) setOf(Unit) else emptySet() }, {
        val repo = session.repo
        combine(repo.channels.rows, repo.members.rows, repo.users.rows, repo.channelsWithoutAccess) { channels, members, users, denied ->
            suspend { withContext(Dispatchers.Default) { verificationPeers(session.config.userId, channels, members, users, denied) } }
        }.collectLatest { prepare -> peers = prepare() }
    }) { _, _ -> }
    return if (active) peers else emptyList()
}

private class EncryptionApproval(
    val target: ConnectedScreenState.DmConfirmation, val visit: String, val valid: Boolean,
)
private enum class ApprovalAction { Approve, Dismiss }

private fun ConnectedScreenState.stillEligible(session: Session, target: ConnectedScreenState.DmConfirmation): Boolean {
    val repo = session.repo
    val users = repo.users.displayRows.value.associateBy { it.text("id") }
    return when (target) {
        is ConnectedScreenState.DmConfirmation.Create ->
            target.targets == dmTargets && dmEncryptionOption(users) == true
        is ConnectedScreenState.DmConfirmation.Existing -> {
            if (target.id != navigation.channelId || target.id in repo.channelsWithoutAccess.value) return false
            val channel = repo.channels.rows.value.find { it.text("id") == target.id } ?: return false
            val members = repo.members.rows.value.filter { it.text("channel_id") == target.id }
            members.any { it.text("user_id") == session.config.userId } && !channel.present("deleted_at") &&
                canEncryptDm(channel, members, users)
        }
    }
}

@Composable
internal fun EncryptionConfirmation(
    session: Session, state: ConnectedScreenState, env: Environment, channelId: String?, channel: Row?,
    member: Boolean, channelMembers: List<Row>, usersById: Map<String, Row>,
    onConfirm: (ConnectedScreenState.DmConfirmation) -> Unit,
) {
    val target = state.confirmingEncryptDm ?: return
    val visit = state.navigation.visitId
    val valid = when (target) {
        is ConnectedScreenState.DmConfirmation.Create ->
            state.dmTargets == target.targets && state.dmEncryptionOption(usersById) == true
        is ConnectedScreenState.DmConfirmation.Existing ->
            target.id == channelId && member && channel != null && state.canEncryptDm(channel, channelMembers, usersById)
    }
    val frame = EncryptionApproval(target, visit, valid)
    val store = rememberScreenStore<EncryptionApproval, ApprovalAction, Unit>(Triple(state, visit, target),
        frame, { emptySet() }, {}) { current, action ->
        if (state.confirmingEncryptDm !== current.target || state.navigation.visitId != current.visit ||
            state.saving || !session.scope.isActive) return@rememberScreenStore
        if (action == ApprovalAction.Dismiss || !current.valid || !state.stillEligible(session, current.target)) {
            state.confirmingEncryptDm = null
        } else if (env.visible) onConfirm(current.target)
    }
    if (!valid) {
        SideEffect { store.dispatch(ApprovalAction.Dismiss) }
        return
    }
    EncryptDmConfirmDialog(
        colors = AndroidColors(env.dark), title = session.t("e2ee.convert.titleDm"),
        description = session.t("e2ee.convert.description"),
        points = listOf(session.t("e2ee.convert.points.future"), session.t("e2ee.convert.points.earlier"),
            session.t("e2ee.convert.points.irreversible")),
        confirmLabel = session.t("e2ee.convert.confirm"), cancelLabel = session.t("common.cancelShort"),
        busy = state.saving, onDismiss = { store.dispatch(ApprovalAction.Dismiss) },
        onConfirm = { store.dispatch(ApprovalAction.Approve) },
    )
}
