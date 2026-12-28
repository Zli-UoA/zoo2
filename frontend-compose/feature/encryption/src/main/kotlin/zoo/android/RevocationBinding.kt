package zoo.android

import androidx.compose.runtime.*
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.*
import zoo.Session
import zoo.author
import zoo.text
import zoo.crypto.*
import zoo.crypto.ffi.RevocationScope
import zoo.crypto.ffi.RevocationStage
import zoo.crypto.ffi.RevocationSummary

/** 保留中の失効の初期読み出しは暗号化設定と共有する。ここでは summary を購読する。 */
private class DeviceRevocation(
    private val session: Session,
    private val platform: ScreenPlatform,
    private val revocation: DeviceRevocations,
    private val deviceId: String?,
    private val activity: ActivityActions?,
    private val onFinished: () -> Unit,
) : RevocationAccess {
    private val visit = activity?.navigation?.visitId
    override val pending get() = revocation.summary

    fun current() = session.scope.isActive && session.config.userId == revocation.userId &&
        platform.e2ee?.revocation === revocation && platform.e2ee?.currentDeviceId == deviceId &&
        platform.env.visible && activity?.navigation?.visible != false && activity?.navigation?.visitId == visit

    override suspend fun devices(): List<DeviceOption> {
        check(current())
        val locale = session.env.locale
        return withContext(Dispatchers.Default) {
            fun date(value: String) = androidFormatTimestamp(value, "yyyy/MM/dd", locale) + " " +
                androidFormatTimestamp(value, "HH:mm", locale)
            revocation.loadDevices(deviceId).map {
                DeviceOption(it.deviceId, it.displayName, date(it.createdAt), it.lastSeenAt?.let(::date), it.current, it.signed)
            }
        }
    }

    override fun names(notes: List<NotResignedUser>): Flow<Map<String, String>> = session.repo.users.displayRows.map { rows ->
        val ids = notes.mapTo(mutableSetOf()) { it.userId }
        buildMap {
            for (row in rows) {
                val id = row.text("id")
                if (id in ids) put(id, author(row).ifBlank { id })
            }
        }
    }.flowOn(Dispatchers.Default).conflate()

    override suspend fun unlock(
        step: RevocationStep.Unlock, method: UnlockMethod, prepared: (RevocationStep.Unlock) -> Unit,
    ): RevocationStep {
        revocation.openSecretStorage(method)
        currentCoroutineContext().ensureActive()
        check(current() && deviceId !in step.deleted && pending.value?.revocationId == step.resumeId)
        if (step.resumeId == null) {
            if (!step.alreadyDeleted) {
                revocation.deleteSelectedDevices(step.deleted)
                prepared(step.copy(alreadyDeleted = true))
            }
            return begin(step.scope, step.deleted)
        }
        return when (val resumed = revocation.resume(step.resumeId)) {
            is RevocationResume.Resumed -> review(resumed.summary, null)
            is RevocationResume.Restart -> {
                // 再開元の記録は既に消えたため、開始が失敗しても端末を繰り返し削除しない。
                prepared(RevocationStep.Unlock(resumed.scope, resumed.deletedDevices, null, alreadyDeleted = true))
                begin(resumed.scope, resumed.deletedDevices)
            }
            is RevocationResume.Conflict -> RevocationStep.Conflict(resumed.revocationId)
        }
    }

    private suspend fun begin(scope: RevocationScope, deleted: List<String>): RevocationStep {
        val summary = revocation.begin(scope, deleted)
        return review(summary, if (scope == RevocationScope.FULL) revocation.newRecoveryKey() else null)
    }

    private suspend fun review(summary: RevocationSummary, key: String?) = withContext(Dispatchers.Default) {
        RevocationStep.Review(summary, key, summary.notResignedUsers())
    }

    override suspend fun addPasskey() {
        val passkey = checkNotNull(activity?.passkey)
        revocation.addPasskey(passkey.client, passkey.rpId, null)
    }

    override suspend fun execute(id: String, progress: (RevocationStage) -> Unit) =
        revocation.continueRevocation(null, activity?.reauth?.let { re -> { re.reauthenticate() } }, id) { progress(it.stage) }

    override suspend fun abandon(id: String) = revocation.abandon(id)

    override suspend fun reload() {
        try { revocation.status() }
        catch (cancelled: CancellationException) { throw cancelled }
        catch (_: Exception) { /* 保存済みの進捗を保つ。 */ }
    }

    override fun authz(services: Boolean) {
        val links = platform.issuer?.let { AuthzRevocationUrls.fromIssuer(it) } ?: return
        platform.action("open:" + if (services) links.services else links.security)
    }

    override fun finished() = onFinished()
    override fun dispose() = revocation.dispose()
}

@Composable
internal fun rememberRevocationStore(
    session: Session, platform: ScreenPlatform, revocation: DeviceRevocations, currentDeviceId: String?,
    enabled: Boolean, unlocked: Boolean, onFinished: () -> Unit,
): RevocationStore {
    val owner = rememberCoroutineScope()
    val screen = LocalActivityActions.current
    val finished by rememberUpdatedState(onFinished)
    val access = remember(session, revocation, screen, currentDeviceId, screen?.navigation?.visitId) {
        DeviceRevocation(session, platform, revocation, currentDeviceId, screen) { finished() }
    }
    val store = remember(access) { RevocationStore(owner, access, access::current) }
    DisposableEffect(store) { onDispose(store::close) }
    val visible = access.current()
    SideEffect { store.display(visible, enabled, unlocked) }
    return store
}
