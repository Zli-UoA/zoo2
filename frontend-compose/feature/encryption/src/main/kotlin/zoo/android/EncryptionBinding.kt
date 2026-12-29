package zoo.android

import androidx.compose.runtime.*
import io.ktor.http.encodeURLParameter
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.collectLatest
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
    private val session: Session, private val platform: ScreenPlatform,
    private val manager: DeviceEncryption, private val ready: ActiveKeyStore?,
    private val screen: ActivityActions?,
) : EncryptionOperations {
    private val keys = EncryptionKeys<SetupSession>()
    private var revision: Long? = null

    private fun ensureCurrent() {
        check(session.scope.isActive && platform.e2ee === manager && ready != null && manager.readyStore.value === ready)
    }

    override fun close() = keys.close()

    private var verifiedConnection = -1
    private var verifiedDevices = -1L

    private fun ensureVerified() {
        ensureCurrent()
        check(session.networkRevision == verifiedConnection && platform.env.online &&
            manager.directory?.changes?.value?.revision == verifiedDevices)
    }

    private suspend fun load(): EncryptionSummary {
        val directory = checkNotNull(manager.directory)
        val connection = session.networkRevision
        val version = directory.changes.value.revision
        fun current() = session.scope.isActive && platform.e2ee === manager && manager.readyStore.value === ready &&
            connection == session.networkRevision && version == directory.changes.value.revision
        var summary: EncryptionSummary? = null
        DisplayRead {
            val checked = directory.read(checkNotNull(ready), connection)
            val locale = session.env.locale
            session.prepareDisplay {
                fun date(value: String) = androidFormatTimestamp(value, "yyyy/MM/dd", locale) + " " +
                    androidFormatTimestamp(value, "HH:mm", locale)
                EncryptionSummary(checked.status, checked.devices.map { row ->
                    fun date(value: String?, key: String) = value?.takeIf(String::isNotBlank)?.let {
                        session.t(key, "date" to "${platform.day(it)} ${platform.time(it)}")
                    }
                    val details = listOfNotNull(
                        session.t("e2ee.devices.unsigned").takeUnless { row.signed },
                        date(row.createdAt, "e2ee.devices.created"), date(row.lastSeenAt, "e2ee.devices.lastSeen"), row.deviceId,
                    ).joinToString(" · ")
                    EncryptionDevice(row.deviceId, row.displayName.orEmpty(), details)
                }, checked.devices.map {
                    DeviceOption(it.deviceId, it.displayName, date(it.createdAt), it.lastSeenAt?.let(::date), it.current, it.signed)
                })
            }
        }.collect(::current, onDenied = { directory.invalidate(denied = true) }) { value, _ ->
            verifiedConnection = connection
            verifiedDevices = version
            summary = value
        }
        return checkNotNull(summary)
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
                    ensureVerified()
                    val repo = session.repo
                    val channels = checkNotNull(repo.channels.connectionRows.value)
                    val members = checkNotNull(repo.members.connectionRows.value)
                    val denied = repo.channelsWithoutAccess.value
                    val peers = withContext(Dispatchers.Default) {
                        verificationPeers(session.config.userId, channels, members, emptyList(), denied)
                    }
                    ensureVerified()
                    check(channels === repo.channels.connectionRows.value && members === repo.members.connectionRows.value &&
                        denied === repo.channelsWithoutAccess.value && peers.any { it.first == command.user })
                    checkNotNull(manager.sas).request(command.user)
                    EncryptionResult.Done
                }
                is EncryptionCommand.Rename -> {
                    session.api.request("/api/e2ee/devices/${command.device.id.encodeURLParameter()}", "PATCH",
                        obj("display_name" to command.name), beforeSend = ::ensureVerified)
                    EncryptionResult.Refresh
                }
                is EncryptionCommand.Delete -> {
                    session.api.request("/api/e2ee/devices/${command.device.id.encodeURLParameter()}", "DELETE", beforeSend = {
                        ensureVerified()
                        check(manager.currentDeviceId != null && manager.currentDeviceId != command.device.id)
                    })
                    EncryptionResult.Refresh
                }
            }
            ensureCurrent()
            if (result == EncryptionResult.Refresh) {
                val removed = (command as? EncryptionCommand.Delete)?.device?.id
                manager.directory?.invalidate(setOfNotNull(removed))
            }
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
        combine(repo.directory, repo.channelsWithoutAccess) { directory, denied ->
            suspend { withContext(Dispatchers.Default) {
                verificationPeers(session.config.userId, directory.channels, directory.members, directory.users, denied)
            } }
        }.collectLatest { prepare -> peers = prepare() }
    }) { _, _ -> }
    return if (active) peers else emptyList()
}

private class EncryptionApproval(
    val target: DmConfirmation, val visit: String, val valid: Boolean,
)
private enum class ApprovalAction { Approve, Dismiss }

private fun EncryptionWindow.stillEligible(session: Session, target: DmConfirmation): Boolean {
    val repo = session.repo
    val directory = repo.directory.value
    val users = directory.usersById
    return when (target) {
        is DmConfirmation.Create ->
            target.targets == dmTargets && dmEncryptionOption(users) == true
        is DmConfirmation.Existing -> {
            if (target.id != navigation.channelId || target.id in repo.channelsWithoutAccess.value) return false
            val channel = directory.byId[target.id] ?: return false
            val members = directory.membersByChannel[target.id].orEmpty()
            members.any { it.text("user_id") == session.config.userId } && !channel.present("deleted_at") &&
                canEncryptDm(channel, members, users)
        }
    }
}

@Composable
fun EncryptionConfirmation(
    session: Session, state: EncryptionWindow, env: Environment, channelId: String?, channel: Row?,
    member: Boolean, channelMembers: List<Row>, usersById: Map<String, Row>,
    onConfirm: (DmConfirmation) -> Unit,
) {
    val target = state.confirmingEncryptDm ?: return
    val visit = state.navigation.visitId
    val valid = when (target) {
        is DmConfirmation.Create ->
            state.dmTargets == target.targets && state.dmEncryptionOption(usersById) == true
        is DmConfirmation.Existing ->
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
