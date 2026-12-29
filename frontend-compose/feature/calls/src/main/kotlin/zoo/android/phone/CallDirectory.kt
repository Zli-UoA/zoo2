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
    private val directory = app.repo.directory.value
    private val denied = app.repo.channelsWithoutAccess.value
    private val users = directory.users
    private val account = app.config.userId
    private val locale = app.env.locale
    private val labels = listOf("dms.selfName", "dms.selfNotes", "dms.untitled").associateWith { app.t(it) }

    fun current(app: Session) = directory === app.repo.directory.value && denied === app.repo.channelsWithoutAccess.value

    fun target(channel: String, invitee: String?): OutgoingTarget? {
        if (channel in denied) return null
        val room = directory.byId[channel] ?: return null
        if (room.present("archive_at") || room.indicatesEncryption()) return null
        val name = room.text("channel_name")
        if (invitee == null && !room.isDmChannel()) return OutgoingTarget(false, name)
        val ids = directory.memberIds[channel].orEmpty()
        if (invitee != null) {
            if (room.isDmChannel() || invitee == account || invitee !in ids ||
                users.none { it.text("id") == invitee && it.callable() }) return null
            return OutgoingTarget(false, name)
        }
        if (account !in ids) return null
        val people = directory.usersById
        val title = dmDisplay(name, account, people, locale, labels::getValue) { ids }.title
        return OutgoingTarget(true, title, (ids - account).singleOrNull())
    }
}

private fun Row.callable() = !flag("is_bot") && !flag("is_deactivated")

fun callPeerId(channel: String, account: String, members: List<Row>): String? =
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
    val roster = if (invites || read.kind == "dm" && read.peer == null)
        app.repo.directory.map { it.users to it.membersByChannel[read.target].orEmpty() }
    else app.repo.users.displayRows.map { it to emptyList<Row>() }
    val invitationRows = if (invites) snapshotFlow {
        Invitations(phone.participants, phone.outgoingInvites, phone.inviteSlots)
    } else flowOf(null)
    val directory = combine(roster, invitationRows) { (users, rows), invitation ->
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
