package zoo.android

import androidx.compose.runtime.*
import io.ktor.http.encodeURLParameter
import kotlinx.coroutines.flow.first
import zoo.*
import zoo.android.ui.*

internal typealias ChannelListHost = ListHost<ChannelWindow, *>

/** [item] は名簿にない相手（未同期・共有範囲外）でも名前・@名・アバターを出すための一覧の行。 */
data class UserDetailRequest(val userId: String, val item: SelectionItem? = null, val removal: SelectionItem? = null)

/** 一覧と編集ページが共有する操作。送信中に表示先が替わったら元の訪問の編集を閉じない。 */
interface ChannelWindow : ListWindow, EncryptionWindow {
    val app: Session
    val pins: List<String>
    val threadDetails: Row
    val channelName: String
    val channelDescription: String
    val channelPrivate: Boolean
    val channelSensitive: Boolean
    val channelEncrypted: Boolean
    val encryptedDm: Boolean
    var channelSaveError: String?
    var memberToRemove: SelectionItem?
    /** 一覧で選んだメンバーの詳細（ステータスなど）。削除できる相手なら [UserDetailRequest.removal] を持つ。 */
    var userDetail: UserDetailRequest?
    var leaveTarget: Pair<String, String?>?
    fun request(block: suspend () -> Unit)
    suspend fun loadThread(id: String, operation: String? = null, refreshList: Boolean = true)
    fun selectedEncryptedDmId(channels: List<Row>): String?
    fun confirmEncryptDm()

    fun threadSettingsPage(threadId: String, canManage: Boolean, member: Boolean) =
        AndroidScreen.SettingsDetail(app.t("android.thread.settingsTitle"),
            threadSettings(threadId, canManage, member), parent = TopPage.Channels)

    fun threadSettings(threadId: String, canManage: Boolean, member: Boolean): List<SettingsGroup> {
        val detail = threadDetails.takeIf { it.text("id") == threadId } ?: return emptyList()
        val joined = detail.text("membership") == "joined"
        val archived = detail.present("thread_archive_at")
        return listOf(SettingsGroup(app.t("threads.title"), buildList {
            if (archived && canManage) {
                if (!joined) add(SettingsEntry.Destination("thread-reopen-and-join", app.t("threads.reopenAndJoin")))
                add(SettingsEntry.Destination("thread-unarchive", app.t("threads.reopen")))
            } else if (!archived && member) {
                add(SettingsEntry.Destination(if (joined) "thread-leave" else "thread-join", if (joined) app.t("members.leave") else app.t("members.join")))
            }
            add(SettingsEntry.Destination("thread-members", app.t("bubbleChat.participants"), detail.text("participant_count").ifBlank { null }))
        }))
    }

    fun canEditMembers(channel: Row): Boolean = !channel.flag("is_dm") &&
        !channel.present("archive_at") && canManage(channel, app.config.userId, app.canAdminister)

    fun addMember(channel: Row, userId: String) {
        if (!canEditMembers(channel)) return
        val visit = listVisit()
        request {
            app.api.request("/api/channels/${channel.text("id").encodeURLParameter()}/users", "POST", obj("user_id" to userId))
            if (visit == listVisit()) {
                query = ""
                overlay = "members"
            }
        }
    }

    fun removeMember(channel: Row, userId: String) {
        if (!canEditMembers(channel) || userId == app.config.userId) return
        val visit = listVisit()
        request {
            app.api.request("/api/channels/${channel.text("id").encodeURLParameter()}/users/${userId.encodeURLParameter()}", "DELETE")
            if (visit == listVisit() && memberToRemove?.id == userId) memberToRemove = null
        }
    }

    private fun channelVisibility(channel: Row, encrypted: Boolean): Pair<UiIcon, String> = when {
        encrypted -> UiIcon.ChannelLockKeyhole to app.t("channelLink.encryptedChannel")
        channel.isDmChannel() -> UiIcon.Groups to app.t("dms.title")
        channel.flag("is_private") -> UiIcon.ChannelLock to app.t("channelLink.privateChannel")
        else -> UiIcon.ChannelHash to app.t("android.channel.publicChannel")
    }

    private fun channelPin(channel: Row, member: Boolean): SettingsEntry.Destination? {
        if (!member || channel.present("archive_at")) return null
        val pinned = channel.text("id") in pins
        return SettingsEntry.Destination(
            if (pinned) "unpin" else "pin",
            if (pinned) app.t("channelPins.unpin") else app.t("channelPins.pin"),
        )
    }

    fun channelHeaderDetails(
        channel: Row, member: Boolean, encrypted: Boolean, notificationLevel: String?, memberCount: String?,
    ): ChannelHeaderDetails {
        val visibility = channelHeaderVisibility(channel, encrypted)
        val archived = channel.present("archive_at")
        return ChannelHeaderDetails(
            visibility = visibility?.first,
            visibilityLabel = visibility?.second?.let { app.t(it) }.orEmpty(),
            topic = channel.text("topic"),
            memberCount = memberCount,
            canAddMember = canEditMembers(channel),
            notificationLevel = if (member && !archived) notificationLevelLabel(notificationLevel) else null,
            pin = channelPin(channel, member),
            archived = archived,
        )
    }

    private fun notificationLevelLabel(level: String?): String = app.t(when (level) {
        "all" -> "android.channel.notifyAllPosts"
        "mentions" -> "notifications.filterMentions"
        "mute" -> "android.channel.notifyMentionsOnly"
        else -> "notifications.levelLoading"
    })

    private fun channelNotificationEntries(level: String?): List<SettingsEntry> {
        if (level == null) return listOf(SettingsEntry.Information("notification:loading", notificationLevelLabel(null)))
        return listOf(
            SettingsEntry.Choice("notification:all", notificationLevelLabel("all"), level == "all",
                app.t("android.channel.notifyAllPostsDetail")),
            SettingsEntry.Choice("notification:mentions", notificationLevelLabel("mentions"), level == "mentions",
                app.t("android.channel.notifyMentionsDetail")),
            SettingsEntry.Choice("notification:mute", notificationLevelLabel("mute"), level == "mute",
                app.t("android.channel.notifyMentionsOnlyDetail")),
        )
    }

    private fun canEditChannel(channel: Row) = !channel.isDmChannel() && !channel.present("archive_at") &&
        canManage(channel, app.config.userId, app.canAdminister)

    fun channelInformation(channel: Row, title: String, encrypted: Boolean, online: Boolean): AndroidScreen {
        val heading = app.t("android.channel.information")
        val editable = canEditChannel(channel)
        val details = SettingsGroup("", buildList {
            if (!editable) add(SettingsEntry.Information("name", app.t("android.channelEditor.name"), title))
            channel.text("topic").takeIf(String::isNotBlank)?.let {
                add(SettingsEntry.Information("topic", app.t("android.channel.topic"), it))
            }
            if (!editable) channel.text("description").takeIf(String::isNotBlank)?.let {
                add(SettingsEntry.Information("description", app.t("android.channelEditor.description"), it))
            }
            if (editable && !encrypted) {
                add(SettingsEntry.Toggle("channel-private", app.t("slackImport.private"), channelPrivate))
            } else {
                add(SettingsEntry.Information("visibility", channelVisibility(channel, encrypted).second))
            }
            if (channel.present("archive_at")) add(SettingsEntry.Information("archived", app.t("moderation.archived")))
            if (editable) add(SettingsEntry.Toggle("channel-sensitive", app.t("android.channelEditor.sensitive"), channelSensitive))
        })
        if (!editable) return AndroidScreen.SettingsDetail(heading, listOf(details), TopPage.Channels, settingsId = "channel-info")
        return AndroidScreen.EditChannel(heading, channelName, channelDescription, app.t("common.save"),
            online && channelName.isNotBlank() && !saving, saveError = channelSaveError, channelDetails = details)
    }

    fun channelSettings(
        channel: Row, member: Boolean, encrypted: Boolean, notificationLevel: String?,
        members: List<Row>, users: Map<String, Row>, memberCount: String? = null, notificationsOnly: Boolean = false,
    ): List<SettingsGroup> {
        val archived = channel.present("archive_at")
        val dm = channel.isDmChannel()
        val manages = !dm && canManage(channel, app.config.userId, app.canAdminister)
        // 通知設定は既存の Shape から表示する。初回の同期前は選択を出さない。
        if (notificationsOnly) {
            return if (member && !archived) listOf(SettingsGroup("", channelNotificationEntries(notificationLevel)))
            else emptyList()
        }

        return listOf(
            SettingsGroup(app.t("moderation.manageChannel"), buildList {
                add(SettingsEntry.Destination("channel-info", app.t("android.channel.information"),
                    categoryIcon = channelVisibility(channel, encrypted).first))
                add(SettingsEntry.Destination("members", app.t("android.channel.viewMembers"), memberCount, UiIcon.Groups))
                if (canEditMembers(channel)) {
                    add(SettingsEntry.Destination("add-member", app.t("members.addLabel"), categoryIcon = UiIcon.UserAdd))
                }
                if (!dm && !archived && !member && !channel.flag("is_private")) {
                    add(SettingsEntry.Destination("join", app.t("members.join"), categoryIcon = UiIcon.UserAdd))
                }
                // 送信前に保存した履歴は平文を防ぐ。応答を失ったときは同じ ID で再試行できる。
                if (member && canEncryptDm(channel, members, users)) {
                    add(SettingsEntry.Destination("encrypt-dm", app.t("e2ee.convert.actionDm"),
                        categoryIcon = UiIcon.ChannelLockKeyhole))
                }
            }),
            SettingsGroup(app.t("android.channel.personalSettings"), buildList {
                if (member && !archived) {
                    add(SettingsEntry.Destination("channel-notification-settings", app.t("notifications.title"),
                        notificationLevelLabel(notificationLevel), UiIcon.Bell, wrapValue = true))
                }
                channelPin(channel, member)?.let { add(it.copy(categoryIcon = UiIcon.Pin)) }
            }),
            SettingsGroup(app.t("android.channel.confirmActions"), buildList {
                if (!dm && !archived && member) {
                    add(SettingsEntry.Confirmation("leave", app.t("members.leave")))
                }
                if (manages) {
                    add(SettingsEntry.Confirmation(if (archived) "unarchive" else "archive",
                        if (archived) app.t("android.channel.unarchive") else app.t("moderation.archive"),
                        if (archived) UiIcon.Refresh else UiIcon.Archive, destructive = !archived))
                }
            }),
        ).filter { it.entries.isNotEmpty() }
    }

    fun leave(currentChannel: String?, currentThread: String?) {
        val target = leaveTarget ?: return
        leaveTarget = null
        if (target.first != currentChannel || target.second != null && target.second != currentThread) return
        val visit = listVisit()
        request {
            val thread = target.second
            if (thread == null) {
                val joinedAt = app.repo.membershipJoinedAt(target.first)
                app.api.request("/api/channels/${target.first.encodeURLParameter()}/leave", "POST")
                val room = app.repo.channels.replicatedRows.value.firstOrNull { it.text("id") == target.first }
                if (room?.readableAfterLeave() == true) app.repo.forgetChannelMembership(target.first, joinedAt)
                else app.repo.invalidateChannel(target.first)
                if (visit == listVisit()) {
                    overlay = null
                    navigation.navigate("/")
                }
            } else {
                loadThread(thread, "leave")
            }
        }
    }

    fun archiveChannel(channel: Row, operation: String) {
        if (channel.isDmChannel() || !canManage(channel, app.config.userId, app.canAdminister)) return
        val visit = listVisit()
        request {
            app.api.request("/api/channels/${channel.text("id").encodeURLParameter()}/$operation", "POST")
            if (visit == listVisit()) overlay = "channel-settings"
        }
    }
}
