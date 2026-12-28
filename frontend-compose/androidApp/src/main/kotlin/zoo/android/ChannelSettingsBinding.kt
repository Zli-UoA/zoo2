package zoo.android

import androidx.compose.runtime.*
import io.ktor.http.encodeURLParameter
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.flowOn
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import zoo.*
import zoo.android.ui.*

internal val channelSettingActions = setOf(
    "channel-info", "channel-notifications", "channel-notification-settings", "channel-private", "channel-sensitive",
    "channel-encrypted", "encrypt-dm", "members", "add-member", "pin", "unpin", "join", "leave", "archive",
    "unarchive", "thread-settings", "thread-members", "thread-join", "thread-leave", "thread-unarchive",
    "thread-reopen-and-join", "people", "bubble-participants",
)

/** 入力欄を共用する公開プロフィールや、同じチャンネルを開き直した後の入力とは別の送信。 */
internal data class ChannelEdit(
    val visit: ListVisit, val name: String, val description: String, val privateChannel: Boolean,
    val sensitive: Boolean, val encrypted: Boolean,
) {
    fun validFor(channel: Row?, session: Session): Boolean {
        if (name.isBlank()) return false
        if (visit.overlay == "create") return !encrypted || privateChannel
        if (visit.overlay != "channel-info" || channel == null || channel.text("id") != visit.channel) return false
        return !channel.isDmChannel() && !channel.present("archive_at") && !channel.present("deleted_at") &&
            visit.channel !in session.repo.channelsWithoutAccess.value &&
            canManage(channel, session.config.userId, session.canAdminister) &&
            (privateChannel || !channel.indicatesEncryption() && !session.isEncryptedChannel(channel.text("id")))
    }

    suspend fun save(session: Session) {
        val payload = obj("channel_name" to name.trim(), "description" to description,
            "is_private" to privateChannel, "is_nsfw" to sensitive)
        if (visit.overlay == "create") {
            session.createChannel(JsonObject(payload + ("encrypted" to JsonPrimitive(encrypted))))
        } else {
            val id = checkNotNull(visit.channel)
            session.repo.channels.write(session.api, "/api/channels/${id.encodeURLParameter()}", "PATCH", payload,
                beforeSend = {
                    // 認証の待機中にも管理権限や公開範囲が変わりうる。送信先は受理済みの ID に固定する。
                    val current = session.repo.channels.connectionRows.value?.firstOrNull { it.text("id") == id }
                    check(validFor(current, session))
                })
        }
    }
}

internal fun ConnectedScreenState.channelEdit() =
    ChannelEdit(listVisit(), channelName, channelDescription, channelPrivate, channelSensitive, channelEncrypted)

/** 設定の表示には同期済みの控えを使えても、変更には現在の接続で確認した値が必要。 */
internal fun ListHost.liveChannel(): Row? {
    val id = visit.channel ?: return null
    if (id in repo.channelsWithoutAccess.value) return null
    return repo.channels.connectionRows.value?.firstOrNull { it.text("id") == id && !it.present("deleted_at") }
}

internal class ChannelContext(
    val channel: Row?, val title: String, val members: List<Row>, val users: Map<String, Row>, val member: Boolean,
    val count: String?, val encrypted: Boolean, val level: String?, val threadCanReopen: Boolean,
) {
    fun settings(state: ConnectedScreenState, row: Row, notificationsOnly: Boolean) =
        AndroidScreen.ChannelSettings(title,
            state.channelSettings(row, member, encrypted, level, members, users, count, notificationsOnly),
            row.text("id"), notificationsOnly)

    fun screen(host: ListHost): AndroidScreen? {
        val state = host.state
        val session = host.session
        val online = host.env.online
        return when (host.visit.overlay) {
            "channel-settings", "archive", "unarchive" -> channel?.let { settings(state, it, false) }
            "channel-notifications", "channel-notification-settings" -> channel?.let { settings(state, it, true) }
            "channel-info" -> channel?.let { state.channelInformation(it, title, encrypted, online) }
            "create" -> AndroidScreen.EditChannel(session.t("channels.createTitle"), state.channelName,
                state.channelDescription, session.t("android.channel.create"),
                online && state.channelName.isNotBlank() && !state.saving, creating = true,
                privateChannel = state.channelPrivate, saveError = state.channelSaveError,
                sensitive = state.channelSensitive, encrypted = state.channelEncrypted.takeIf { state.channelPrivate })
            "thread-settings" -> host.visit.thread?.let { id ->
                AndroidScreen.SettingsDetail(session.t("android.thread.settingsTitle"),
                    state.threadSettings(id, threadCanReopen, member), parent = TopPage.Channels)
            }
            else -> null
        }
    }
}

internal data class ChannelAccess(
    val member: Boolean, val dm: Boolean, val archived: Boolean, val manager: Boolean, val privateChannel: Boolean,
    val canPost: Boolean, val threadMembership: String?, val threadArchived: Boolean,
) {
    fun permits(id: String): Boolean = when (id) {
        "join" -> !member && !privateChannel && !archived && !dm
        "leave" -> member && !archived && !dm
        "archive" -> manager && !archived && !dm
        "unarchive" -> manager && archived && !dm
        "add-member", "channel-sensitive", "channel-private" -> manager && !archived && !dm
        "encrypt-dm" -> dm && member && !archived
        "thread-join" -> member && !archived && !threadArchived && threadMembership in setOf("none", "left")
        "thread-leave" -> member && !archived && !threadArchived && threadMembership == "joined"
        "thread-unarchive" -> member && !archived && canPost && threadArchived && !threadMembership.isNullOrEmpty()
        "thread-reopen-and-join" -> member && !archived && canPost && threadArchived && threadMembership in setOf("none", "left")
        "pin", "unpin",
        "notification:all", "notification:mentions", "notification:mute" -> member && !archived
        else -> false
    }
}

private fun ListHost.access(channel: Row, context: ChannelContext): ChannelAccess? {
    val memberships = repo.members.connectionRows.value ?: return null
    val joined = !repo.sidebarChannelExcluded(channel.text("id")) &&
        memberships.any { it.text("channel_id") == visit.channel && it.text("user_id") == me && !it.present("deleted_at") }
    val thread = state.threadDetails.takeIf { it.text("id") == visit.thread }
    val policy = channel.channelPolicy(me, session.canAdminister)
    return ChannelAccess(joined, channel.isDmChannel(), policy.archived, policy.manager, channel.flag("is_private"),
        context.threadCanReopen && policy.canPost(joined), thread?.text("membership"), thread?.present("thread_archive_at") == true)
}

private fun ListHost.canEncrypt(channel: Row): Boolean {
    val members = repo.members.connectionRows.value?.filter {
        it.text("channel_id") == visit.channel && !it.present("deleted_at")
    } ?: return false
    val recipients = members.mapTo(mutableSetOf()) { it.text("user_id") }
    channel.text("channel_name").directDmPeer(me)?.let(recipients::add)
    val users = repo.users.connectionRows.value?.asSequence()?.filter { it.text("id") in recipients }
        ?.associateBy { it.text("id") } ?: return false
    return state.canEncryptDm(channel, members, users)
}

private fun ListHost.confirmSetting(command: ListConfirmation, context: ChannelContext) {
    val channel = liveChannel() ?: return
    val access = access(channel, context) ?: return
    when (command) {
        is ListConfirmation.Leave -> {
            val target = command.target
            if (state.leaveTarget != target || visit.channel != target.first ||
                target.second != null && target.second != visit.thread) return
            if (access.permits(if (target.second == null) "leave" else "thread-leave")) state.leave(visit.channel, visit.thread)
        }
        is ListConfirmation.Archive -> if (visit.channel == command.id && visit.overlay == command.operation &&
            command.operation in setOf("archive", "unarchive") && access.permits(command.operation)) {
            state.archiveChannel(channel, command.operation)
        }
        is ListConfirmation.Encrypt -> if (visit.overlay == "channel-settings" && command.value == state.confirmingEncryptDm &&
            (command.value as? ConnectedScreenState.DmConfirmation.Existing)?.id == visit.channel &&
            access.permits("encrypt-dm") && canEncrypt(channel)) state.confirmEncryptDm()
        is ListConfirmation.Remove -> Unit
    }
}

private fun ListHost.settingAction(intent: ListIntent.Action, context: ChannelContext) {
    val action = intent.value
    val source = intent.source
    val channel = context.channel
    val id = visit.channel
    if (id != null && id in repo.channelsWithoutAccess.value) return
    when (action) {
        is AndroidUiAction.OpenChannelSettings -> {
            if (channel == null || action.id != id || channel.text("id") != id || visit.overlay != null) return
            if (action.destination == ChannelDestination.AddMember &&
                liveChannel()?.let { !it.isDmChannel() && state.canEditMembers(it) } != true) return
            perform(action, source, channel)
        }
        is AndroidUiAction.ChannelNameChanged, is AndroidUiAction.ChannelDescriptionChanged -> {
            if (source is AndroidScreen.EditChannel && visit.overlay in setOf("channel-info", "create")) {
                state.channelSaveError = null
                perform(action, source, channel)
            }
        }
        AndroidUiAction.SubmitChannel -> {
            val live = liveChannel()
            if (source is AndroidScreen.EditChannel && source.canSubmit && platform.env.online &&
                !state.saving && state.channelEdit().validFor(live, session)) perform(action, source, live)
        }
        is AndroidUiAction.OpenSetting -> {
            val key = action.id
            when {
                key == "people" && source is AndroidScreen.Home -> perform(action, source)
                key == "bubble-participants" && source is AndroidScreen.Bubble -> perform(action, source)
                visit.overlay == "create" && key in setOf("channel-private", "channel-sensitive", "channel-encrypted") ->
                    perform(action, source)
                channel == null || channel.text("id") != id -> return
                key == "thread-settings" && visit.thread != null && visit.overlay == null && source is AndroidScreen.Thread ->
                    perform(action, source, channel)
                key == "thread-members" && visit.overlay == "thread-settings" && state.threadDetails.text("id") == visit.thread ->
                    perform(action, source, channel)
                key in setOf("members", "channel-info") && visit.overlay == "channel-settings" -> perform(action, source, channel)
                key == "channel-notification-settings" && visit.overlay == "channel-settings" &&
                    context.member && !channel.present("archive_at") -> perform(action, source, channel)
                else -> {
                    val inScope = when {
                        key.startsWith("notification:") -> visit.overlay in setOf("channel-notifications", "channel-notification-settings")
                        key.startsWith("thread-") -> visit.thread != null &&
                            (visit.overlay == "thread-settings" || visit.overlay == null && source is AndroidScreen.Thread)
                        key == "channel-private" || key == "channel-sensitive" -> visit.overlay == "channel-info"
                        key == "pin" || key == "unpin" -> visit.overlay == "channel-settings" ||
                            visit.overlay == null && source is AndroidScreen.Conversation
                        else -> visit.overlay == "channel-settings"
                    }
                    if (!inScope) return
                    val latest = liveChannel() ?: return
                    if (access(latest, context)?.permits(key) != true) return
                    if (key == "encrypt-dm" && !canEncrypt(latest)) return
                    if (key == "channel-private" && (latest.indicatesEncryption() || session.isEncryptedChannel(latest.text("id")))) return
                    if (key == "pin" || key == "unpin") {
                        val (confirmed, pending) = data.pins()
                        if ((id in pinsWithPending(confirmed, pending)) != (key == "unpin")) return
                    }
                    perform(action, source, latest)
                }
            }
        }
        else -> Unit
    }
}

private data class SettingsPageState(val visit: ListVisit, val visible: Boolean, val screen: AndroidScreen?)

@Composable
internal fun rememberChannelSettings(host: ListHost, context: ChannelContext): ListPage<AndroidScreen?> {
    val state = host.state
    val visit = host.visit
    val page = SettingsPageState(visit, host.visible, context.screen(host))
    val store = rememberScreenStore<SettingsPageState, ListIntent, String>(state to visit, page,
        { current ->
            val id = current.visit.channel
            if (current.visible && current.screen != null && id != null) setOf(id) else emptySet()
        }, { id ->
            // 共有 Shape の失効を監視する。確認ダイアログが開いたまま権限が消えたら、実行も取り消す。
            val me = host.me
            combine(host.repo.channels.connectionRows, host.repo.members.connectionRows,
                host.repo.channelsWithoutAccess) { channels, members, denied ->
                id !in denied && channels?.any { it.text("id") == id && !it.present("deleted_at") } == true &&
                    members?.any { it.text("channel_id") == id && it.text("user_id") == me && !it.present("deleted_at") } == true
            }.flowOn(Dispatchers.Default).collect { joined ->
                if (!joined && visit == state.listVisit()) {
                    state.leaveTarget = null
                    state.confirmingEncryptDm = null
                }
            }
        },
    ) { current, intent ->
        if (current.visible && host.current(current.visit)) when (intent) {
            is ListIntent.Action -> host.settingAction(intent, context)
            is ListIntent.Confirm -> host.confirmSetting(intent.value, context)
        }
    }
    val shown by store.state.collectChannelState()
    // 入力と権限の変更は同じフレームで反映する。
    return ListPage(if (shown == page) shown.screen else page.screen, store::dispatch)
}
