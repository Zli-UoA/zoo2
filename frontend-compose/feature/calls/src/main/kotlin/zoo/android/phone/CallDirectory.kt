package zoo.android

import androidx.compose.runtime.snapshotFlow
import kotlinx.coroutines.flow.*
import zoo.*
import zoo.android.phone.CallRead
import zoo.android.phone.CallRoster
import zoo.android.ui.CallInviteOption
import zoo.android.ui.CallPeer
import zoo.phone.PhoneController

internal data class OutgoingTarget(val dm: Boolean, val title: String, val peer: String? = null)

/** Capture immutable inputs on Main, resolve recipients on Default, then recheck the versions before calling. */
internal class PhoneDirectory(app: Session) {
    private val channels = app.repo.channels.rows.value
    private val members = app.repo.members.rows.value
    private val users = app.repo.users.displayRows.value
    private val account = app.config.userId
    private val locale = app.env.locale
    private val labels = listOf("dms.selfName", "dms.selfNotes", "dms.untitled").associateWith { app.t(it) }

    fun current(app: Session) = channels === app.repo.channels.rows.value && members === app.repo.members.rows.value &&
        users === app.repo.users.displayRows.value

    fun target(channel: String, invitee: String?): OutgoingTarget? {
        val room = channels.firstOrNull { it.text("id") == channel } ?: return null
        if (room.present("archive_at") || room.indicatesEncryption()) return null
        val name = room.text("channel_name")
        if (invitee == null && !room.isDmChannel()) return OutgoingTarget(false, name)
        val ids = members.asSequence().filter { it.text("channel_id") == channel }.map { it.text("user_id") }.toSet()
        if (invitee != null) {
            if (room.isDmChannel() || invitee == account || invitee !in ids ||
                users.none { it.text("id") == invitee && it.callable() }) return null
            return OutgoingTarget(false, name)
        }
        if (account !in ids) return null
        val people = users.associateBy { it.text("id") }
        val title = dmDisplay(name, account, people, locale, labels::getValue) { ids }.title
        return OutgoingTarget(true, title, (ids - account).singleOrNull())
    }
}

private fun Row.callable() = !flag("is_bot") && !flag("is_deactivated")

internal fun callPeerId(channel: String, account: String, members: List<Row>): String? =
    members.asSequence().filter { it.text("channel_id") == channel && it.text("user_id") != account }
        .map { it.text("user_id") }.distinct().singleOrNull()

private class Invitations(val participants: List<Row>, val outgoing: List<Row>, val slots: Int)
private class People(
    val name: String?, val avatar: String?, val hasUser: Boolean,
    val candidates: List<CallInviteOption>, val pending: List<CallInviteOption>, val slots: Int,
)

/** Directory changes and diagnostics have separate inputs. A stats tick never rescans the workspace. */
internal fun observeCallRoster(app: Session, phone: PhoneController, read: CallRead): Flow<CallRoster> {
    val account = app.config.userId
    val invites = read.full && read.kind == "channel" && read.status == "active"
    val members = if (invites || read.kind == "dm" && read.peer == null) app.repo.members.rows else flowOf(emptyList())
    val invitationRows = if (invites) snapshotFlow {
        Invitations(phone.participants, phone.outgoingInvites, phone.inviteSlots)
    } else flowOf(null)
    val directory = combine(app.repo.users.displayRows, members, invitationRows) { users, rows, invitation ->
        val peer = when {
            read.kind == "dm" -> read.peer ?: callPeerId(read.target, account, rows)
            read.status == "incoming" -> read.peer
            else -> null
        }
        val caller = peer?.let { id -> users.firstOrNull { it.text("id") == id } }
        if (invitation == null) {
            People(caller?.dmUserName(), caller?.text("avatar_url"), peer != null, emptyList(), emptyList(), 0)
        } else {
            val byId = users.associateBy { it.text("id") }
            val excluded = invitation.participants.mapTo(mutableSetOf(account)) { it.text("user_id") }
            invitation.outgoing.mapTo(excluded) { it.text("invitee_id") }
            val candidates = rows.asSequence().filter { it.text("channel_id") == read.target }
                .map { it.text("user_id") }.distinct().filterNot { it in excluded }
                .mapNotNull(byId::get).filter { it.callable() }
                .map { CallInviteOption(it.text("id"), author(it)) }.toList()
            val pending = invitation.outgoing.map {
                val id = it.text("invitee_id")
                CallInviteOption(it.text("id"), byId[id]?.let(::author).orEmpty().ifBlank { id })
            }
            People(null, null, false, candidates, pending, invitation.slots)
        }
    }
    val peers = if (read.full && read.status != "incoming") snapshotFlow {
        val stats = phone.peerStats
        val sfu = stats.filterKeys { it.startsWith("sfu-") }.toSortedMap().values
        sfu.map { CallPeer("SFU", it.connectionState, stats = it) } + phone.remoteParticipants.map {
            val id = it.text("session_id")
            CallPeer(it.text("display_name").ifBlank { it.text("user_name") }, phone.peerStates[id],
                it.flag("is_muted"), stats[id], measured = id in stats || sfu.isEmpty())
        }
    } else flowOf(emptyList())
    return combine(directory, peers) { people, connections ->
        CallRoster(people.name, people.avatar, people.hasUser, connections, people.candidates, people.pending, people.slots)
    }.conflate().flowOn(phoneDisplayDispatcher)
}
