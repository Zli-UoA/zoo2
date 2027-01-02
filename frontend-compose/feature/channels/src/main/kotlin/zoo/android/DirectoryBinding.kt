package zoo.android

import androidx.compose.runtime.*
import zoo.*
import zoo.android.ui.*

internal enum class DirectoryKind(val route: String, val title: String, val parent: TopPage = TopPage.Channels) {
    People("people", "home.userSearch", TopPage.Home),
    Bubble("bubble-participants", "bubbleChat.participants", TopPage.Bubble),
    Browse("browse", "channels.browseTitle"),
    Dm("dm", "android.dm.createTitle"),
    Thread("thread-members", "android.thread.participantsTitle"),
    Members("members", "members.title"),
    Invite("add-member", "members.addLabel"),
}

internal fun Row.availableForDm(encrypted: Boolean) = !flag("is_deactivated") && dmUserName() != null &&
    (!flag("is_bot") || !encrypted && flag("bot_dm_enabled"))

internal class DirectoryRows(
    val items: List<SelectionItem>,
    val encryptedDmId: String? = null,
    val encryption: Boolean? = null,
    val validTargets: Boolean = false,
)

internal class DirectoryInput(
    val kind: DirectoryKind,
    val query: String,
    val scope: String?,
    private val me: String,
    val users: List<Row>,
    val channels: List<Row>,
    val members: List<Row>,
    private val denied: Set<String>,
    private val people: List<Row>,
    private val bubble: List<SelectionItem>,
    private val thread: Row,
    val targets: Set<String>,
    val encrypted: Boolean,
    private val pending: List<Row>,
    private val canInvite: Boolean,
    private val access: Any? = null,
    private val text: (String) -> String,
    private val avatarUrl: (Row) -> String? = { null },
) : ListProjection<DirectoryRows> {
    override fun prepare(): DirectoryRows {
        val results = when (kind) {
            DirectoryKind.Dm -> return dms()
            DirectoryKind.People -> people.map(::person)
            DirectoryKind.Bubble -> bubble.filter { it.title.contains(query, true) }
            DirectoryKind.Browse -> visibleChannels(channels).asSequence()
                .filter { it.text("id") !in denied && !it.isDmChannel() && it.text("channel_name").contains(query, true) }
                .map { SelectionItem(it.text("id"), it.text("channel_name"), it.text("description")) }.toList()
            DirectoryKind.Thread -> if (thread.text("id") != scope) emptyList() else
                thread.array("participants").rows().filter { author(it).contains(query, true) }.map(::member)
            DirectoryKind.Members, DirectoryKind.Invite -> {
                val joined = members.asSequence().filter { it.text("channel_id") == scope && !it.present("deleted_at") }
                    .map { it.text("user_id") }.toSet()
                if (kind == DirectoryKind.Members) users.filter {
                    it.text("id") in joined && author(it).contains(query, true)
                }.map(::member) else users.filter {
                    author(it).contains(query, true) || it.text("user_name").contains(query, true)
                }.map { user ->
                    person(user).copy(unavailable = when {
                        user.text("id") in joined -> text("android.members.alreadyJoined")
                        !canInvite -> text("android.members.cannotInvite")
                        else -> null
                    })
                }.sortedBy { it.unavailable != null }
            }
        }
        return DirectoryRows(results)
    }

    private fun person(row: Row) = SelectionItem(row.text("id"), author(row), row.text("user_name"), isUserName = true)

    /** メンバー一覧と参加者は、アバターと在席のランプを添える（docs/user-status.md）。 */
    private fun member(row: Row) = person(row).copy(showAvatar = true, avatar = avatarUrl(row))

    private fun dms(): DirectoryRows {
        val id = targets.singleOrNull()?.let { peer ->
            encryptedDmsByPeer(channels + pending, me)[peer]
        }
        val selected = users.filter { it.text("id") in targets }
        val encryption = encrypted.takeIf { selected.size == targets.size && selected.none { it.flag("is_bot") } }
        val valid = targets.size in 1..9 && (me !in targets || targets.size == 1) &&
            selected.size == targets.size && selected.all { it.availableForDm(encrypted || id != null) } && id !in denied
        val results = users.asSequence().filter { user ->
            val self = user.text("id") == me
            (targets.isEmpty() || self == (me in targets)) && user.availableForDm(encrypted) &&
                (user.dmUserName()?.contains(query, true) == true || user.text("user_name").contains(query.removePrefix("@"), true))
        }.map { user ->
            val self = user.text("id") == me
            val name = user.dmUserName().orEmpty()
            SelectionItem(user.text("id"), if (self) text("dms.selfName").replace("{{name}}", name) else name,
                user.text("user_name"), isUserName = true, selected = user.text("id") in targets)
        }.toList()
        return DirectoryRows(results, id, encryption, valid)
    }

    fun keeps(old: DirectoryInput): Boolean =
        old.kind == kind && old.query == query && old.scope == scope && old.me == me &&
            old.targets == targets && old.encrypted == encrypted && old.canInvite == canInvite &&
            old.denied === denied && old.access === access &&
            (kind != DirectoryKind.Thread || old.thread.text("id") == thread.text("id"))

    fun current(host: ChannelListHost): Boolean {
        val repo = host.repo
        if (host.state.query != query || host.state.overlay != kind.route) return false
        val directory = repo.directory.value
        return when (kind) {
            DirectoryKind.People -> people === host.data.people()
            DirectoryKind.Bubble -> true
            DirectoryKind.Thread -> thread === host.state.threadDetails && host.state.navigation.thread == scope &&
                host.state.navigation.channelId !in repo.channelsWithoutAccess.value
            DirectoryKind.Browse -> channels === repo.channels.displayRows.value && denied === repo.channelsWithoutAccess.value
            DirectoryKind.Dm -> users === directory.users && channels === directory.channels &&
                denied === repo.channelsWithoutAccess.value && targets == host.state.dmTargets && encrypted == host.state.encryptedDm
            DirectoryKind.Invite, DirectoryKind.Members -> scope == host.state.navigation.channelId &&
                scope !in repo.channelsWithoutAccess.value && members === directory.members && users === directory.users
        }
    }
}

@Composable
private fun directoryInput(
    host: ChannelListHost, kind: DirectoryKind, channel: Row?, participants: List<SelectionItem>, denied: Set<String>,
): DirectoryInput {
    val state = host.state
    val repo = host.repo
    val query = state.query
    val locale = host.env.locale
    val roster = kind == DirectoryKind.Invite || kind == DirectoryKind.Members
    val dm = kind == DirectoryKind.Dm
    val directory = if (roster || dm) repo.directory.collectChannelState().value else null
    val users = directory?.users.orEmpty()
    val channels = when {
        dm -> directory?.channels.orEmpty()
        kind == DirectoryKind.Browse -> repo.channels.displayRows.collectChannelState().value
        else -> emptyList()
    }
    val members = if (roster) directory?.members.orEmpty() else emptyList()
    val access = if (kind == DirectoryKind.Browse) repo.channels.displaySources.collectChannelState().value.denied
        else directory?.access
    val people = if (kind == DirectoryKind.People) host.data.people() else emptyList()
    val bubble = if (kind == DirectoryKind.Bubble) participants else emptyList()
    val thread = if (kind == DirectoryKind.Thread) state.threadDetails else EmptyThread
    val targets = if (dm) state.dmTargets else emptySet()
    val encrypted = dm && state.encryptedDm
    val pending = if (dm) remember(host.data) { derivedStateOf { host.data.pendingRows() } }.value else emptyList()
    val scope = when {
        roster -> host.visit.channel
        kind == DirectoryKind.Thread -> host.visit.thread
        else -> null
    }
    val canInvite = kind == DirectoryKind.Invite && channel != null && !channel.isDmChannel() && state.canEditMembers(channel)
    return remember(state, kind, query, scope, locale, access, ListRef(users), ListRef(channels), ListRef(members),
        ListRef(denied), ListRef(people), ListRef(bubble), ListRef(thread), targets, encrypted, ListRef(pending), canInvite) {
        DirectoryInput(kind, query, scope, host.me, users, channels, members, denied, people, bubble, thread,
            targets, encrypted, pending, canInvite, access, host.platform.conversationLabels(locale)) { row ->
            timelineAvatarUrl(host.session.config.apiBaseUrl, row)
        }
    }
}

private val EmptyThread = obj()

private fun ChannelListHost.directoryAction(
    page: ListPageState<DirectoryRows>, intent: ListIntent,
) {
    val search = (intent as? ListIntent.Action)?.value as? AndroidUiAction.Search
    if (search != null) {
        state.query = search.query
        return
    }
    val prepared = page.prepared ?: return
    val input = prepared.input as DirectoryInput
    if (input !== page.input || !input.current(this)) return
    val rows = prepared.rows
    val channel = liveChannel()
    when (intent) {
        is ListIntent.Action -> when (val action = intent.value) {
            is AndroidUiAction.SelectResult -> {
                val item = rows.items.firstOrNull { it.id == action.id && it.unavailable == null } ?: return
                when (input.kind) {
                    // 詳細のシートを開く。削除できる相手は、シートから削除の確認へ進む。
                    DirectoryKind.Members -> state.userDetail =
                        UserDetailRequest(item.id, item, item.takeIf { canChangeMember(channel, item.id, removing = true) })
                    DirectoryKind.Thread -> state.userDetail = UserDetailRequest(item.id, item)
                    DirectoryKind.Invite -> if (canChangeMember(channel, item.id, removing = false)) {
                        state.addMember(checkNotNull(channel), item.id)
                    }
                    DirectoryKind.Browse, DirectoryKind.Dm, DirectoryKind.People -> perform(action, intent.source)
                    DirectoryKind.Bubble -> Unit
                }
            }
            is AndroidUiAction.OpenSetting -> if (input.kind == DirectoryKind.Dm) {
                when (action.id) {
                    "encrypted-dm" -> if (rows.encryption != null && rows.encryptedDmId == null) perform(action, intent.source)
                    "submit-dm" -> if (rows.validTargets && platform.env.online && !state.saving &&
                        state.selectedEncryptedDmId(repo.directory.value.channels) == rows.encryptedDmId &&
                        (intent.source as? AndroidScreen.Directory)?.encryptedDmId == rows.encryptedDmId) {
                        perform(action, intent.source)
                    }
                }
            }
            else -> Unit
        }
        is ListIntent.Confirm -> when (val command = intent.value) {
            is ListConfirmation.Remove -> if (input.kind == DirectoryKind.Members && state.memberToRemove?.id == command.id &&
                canChangeMember(channel, command.id, removing = true)) state.removeMember(checkNotNull(channel), command.id)
            is ListConfirmation.Encrypt -> {
                val choice = command.value as? DmConfirmation.Create ?: return
                if (input.kind == DirectoryKind.Dm && rows.validTargets && state.confirmingEncryptDm == choice &&
                    choice.targets == state.dmTargets && state.encryptedDm && platform.env.online) state.confirmEncryptDm()
            }
            else -> Unit
        }
    }
}

private fun ChannelListHost.canChangeMember(channel: Row?, id: String, removing: Boolean): Boolean {
    if (channel == null || channel.isDmChannel() || !state.canEditMembers(channel) || removing && id == me) return false
    val members = repo.members.connectionRows.value ?: return false
    return members.any { it.text("channel_id") == visit.channel && it.text("user_id") == id && !it.present("deleted_at") } == removing
}

@Composable
fun rememberDirectoryPage(
    host: ChannelListHost, channel: Row?, participants: List<SelectionItem>,
): ListPage<AndroidScreen.Directory>? {
    val kind = DirectoryKind.entries.firstOrNull { it.route == host.visit.overlay } ?: return null
    val denied by host.repo.channelsWithoutAccess.collectChannelState()
    val visible = host.visible && host.visit.channel !in denied
    val input = if (visible) directoryInput(host, kind, channel, participants, denied) else null
    val (prepared, dispatch) = rememberListRows(host, visible, input, act = host::directoryAction)
    val ready = prepared?.takeIf { input != null && input.keeps(it.input as DirectoryInput) }?.rows
    val fresh = prepared?.input === input && input?.current(host) == true
    val dm = kind == DirectoryKind.Dm
    val screen = AndroidScreen.Directory(host.session.t(kind.title), host.state.query, ready?.items.orEmpty(),
        submit = if (dm) host.session.t("android.dm.start") else null,
        canSubmit = dm && fresh && host.env.online && !host.state.saving && ready?.validTargets == true,
        encryption = ready?.encryption, scopeId = input?.scope, encryptedDmId = ready?.encryptedDmId, parent = kind.parent)
    return ListPage(screen, dispatch)
}
