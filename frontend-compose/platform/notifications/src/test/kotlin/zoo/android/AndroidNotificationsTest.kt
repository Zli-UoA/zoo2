package zoo.android

import android.Manifest
import android.app.Activity
import android.app.Notification
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Color
import android.os.Build
import android.os.Bundle
import java.io.ByteArrayOutputStream
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.MockEngineConfig
import io.ktor.client.engine.mock.respond
import io.ktor.client.engine.mock.respondError
import kotlin.test.*
import kotlinx.coroutines.*
import kotlinx.coroutines.test.*
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import org.robolectric.annotation.Implementation
import org.robolectric.annotation.Implements
import org.robolectric.shadows.ShadowNotificationManager
import zoo.*
import zoo.android.phone.INCOMING_NOTIFICATION
import zoo.android.phone.dmNotificationTag

@Suppress("DEPRECATION")
internal fun Notification.displayedImage(expanded: Boolean = false): Bitmap? {
    val context = org.robolectric.RuntimeEnvironment.getApplication()
    val view = if (expanded) bigContentView else contentView
    val image = if (view?.layoutId == zoo.android.platform.notifications.R.layout.notification_reaction) {
        view.apply(context, android.widget.FrameLayout(context))
            .findViewById<android.widget.ImageView>(zoo.android.platform.notifications.R.id.reaction_image).drawable
    } else getLargeIcon()?.loadDrawable(context)
    return (image as? android.graphics.drawable.BitmapDrawable)?.bitmap
}

@OptIn(ExperimentalCoroutinesApi::class)
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [26, 35])
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class AndroidNotificationsTest {
    private class Fixture(
        scope: CoroutineScope, avatarDispatcher: CoroutineDispatcher = Dispatchers.Default,
        channels: List<Row> = emptyList(),
        initialNotifications: List<Row>? = emptyList(),
        engine: MockEngine? = null,
        /** 本人のプロフィール（通知の一時停止）を読み終えているか。読むまでは新着の OS 通知を保留する。 */
        profileLoaded: Boolean = true,
        messages: List<Row>? = null,
        blocked: kotlinx.coroutines.flow.StateFlow<Set<String>>? = null,
        preview: suspend (String) -> ByteArray? = { null },
    ) {
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        val manager = activity.getSystemService(NotificationManager::class.java)
        val requested = mutableListOf<String>()
        val translated = mutableListOf<String>()
        var image = CompletableDeferred<ByteArray>()
        val platform = object : Platform {
            override suspend fun headers() = emptyMap<String, String>()
            override suspend fun readCache(key: String): String? = null
            override suspend fun writeCache(key: String, value: String) {}
            override fun uuid() = "test"
            override fun now() = "2026-11-16T00:00:00Z"
            override fun navigate(path: String) {}
            override fun action(name: String) {}
            override fun translate(key: String, args: Map<String, String>): String {
                translated += key
                return key
            }
            override fun time(timestamp: String) = timestamp
            override fun day(timestamp: String) = timestamp
            override suspend fun cachedAttachmentPreview(cacheKey: String) = preview(cacheKey)
            override suspend fun image(url: String): ByteArray {
                requested += url
                return image.await()
            }
        }
        var apiCalls = 0
        val http = HttpClient(engine ?: MockEngine(MockEngineConfig().apply {
            // 既読操作のタイムアウトより先に模擬通信を処理できるよう、同じテスト時計を使う。
            dispatcher = StandardTestDispatcher(checkNotNull(scope.coroutineContext[TestCoroutineScheduler]))
            addHandler { apiCalls++; error("Network unavailable") }
        }))
        private val repo = Repository(zoo.Config("https://zoo.test", "/api/shapes", "me", false),
            platform, http, scope, synchronize = false, initialChannels = channels)
        val app = Session(if (messages == null && blocked == null) repo else object : SessionRepository by repo {
            override val channelsWithoutAccess = blocked ?: repo.channelsWithoutAccess
            override fun cachedMessages(channelId: String) = messages ?: repo.cachedMessages(channelId)
        }, scope, Environment(visible = false))
        val notifications: AndroidNotifications

        suspend fun registerPush(): AndroidPushRegistration {
            val store = PushBinding(activity)
            val identity = store.bindLogin(store.identity(), app.config.apiBaseUrl, app.config.userId, false)
            return AndroidPushRegistration(activity, app, app.api, identity)
        }

        init {
            shadowOf(activity.application).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)
            if (profileLoaded) app.presence.adoptProfile(obj("presence_override" to "auto"))
            notifications = AndroidNotifications(activity, app, avatarDispatcher)
            notifications.update(initialNotifications)
        }

        fun rows() = manager.activeNotifications.toList()
        fun summary() = rows().single { it.notification.flags and Notification.FLAG_GROUP_SUMMARY != 0 }
        fun close() { notifications.close(); app.close(); http.close(); activity.finish() }
    }

    private fun row(id: String, channel: String = "general", avatar: Boolean = false, kind: String = "mention") = obj(
        "id" to id, "channel_id" to channel, "actor_id" to "alice", "notification_type" to kind,
        "created_at" to "2026-11-16T00:00:00Z", "message_id" to "message-$id",
        "display_data" to obj("actor" to obj("display_name" to "Alice",
            "avatar_url" to if (avatar) "https://media.test/alice.png" else ""),
            "channel" to obj("channel_name" to channel), "message" to obj("content" to "body-$id")),
    )

    @Test @Config(sdk = [35])
    fun newRowsWaitForTheOwnPauseAndRowsThatArriveWhilePausedNeverNotify() = runTest {
        val f = Fixture(backgroundScope, profileLoaded = false)
        try {
            // 本人のプロフィールを読む前の新着は、停止中か分からないので出さずに保留する。
            f.notifications.update(listOf(row("held")))
            assertTrue(f.rows().isEmpty())
            val until = kotlinx.datetime.Instant.fromEpochMilliseconds(System.currentTimeMillis() + 3_600_000).toString()
            f.app.presence.adoptProfile(obj("presence_override" to "auto", "dnd_until" to until))
            f.notifications.update(listOf(row("held"), row("paused")))
            assertTrue(f.rows().isEmpty(), "停止中と分かったら、保留した行も停止中の行も出さない")
            // 再開しても、停止中に届いた行は出さない。再開（サーバーの時刻）の後に作られた新着だけを出す。
            f.app.presence.adoptProfile(obj("presence_override" to "auto",
                "dnd_resumed_at" to kotlinx.datetime.Instant.fromEpochMilliseconds(System.currentTimeMillis()).toString()))
            val after = obj(*row("after").map { it.key to it.value }.toTypedArray(),
                "created_at" to kotlinx.datetime.Instant.fromEpochMilliseconds(System.currentTimeMillis() + 1_000).toString())
            f.notifications.update(listOf(row("held"), row("paused"), after))
            assertEquals(listOf(notificationTag("me", "after")), f.rows().filter {
                it.notification.flags and Notification.FLAG_GROUP_SUMMARY == 0 }.map { it.tag })
        } finally {
            f.close()
        }
    }

    @Test @Config(sdk = [35])
    fun heldRowsThatArrivedBeforeAnExpiredPauseEndedNeverNotify() = runTest {
        // 前回の起動で知った停止の終わり（00:30）。起動後のプロフィールは、期限を過ぎた停止を null で返す。
        val pauseEnd = kotlinx.datetime.Instant.parse("2026-11-16T00:30:00Z").toEpochMilliseconds()
        org.robolectric.RuntimeEnvironment.getApplication().getSharedPreferences("notification-pause", 0).edit()
            .putLong("https://zoo.test|me", pauseEnd).commit()
        val f = Fixture(backgroundScope, profileLoaded = false)
        try {
            val later = obj(*row("later").map { it.key to it.value }.toTypedArray(), "created_at" to "2026-11-16T01:00:00Z")
            f.notifications.update(listOf(row("during"), later))
            assertTrue(f.rows().isEmpty())
            f.app.presence.adoptProfile(obj("presence_override" to "auto"))
            f.notifications.update(listOf(row("during"), later))
            assertEquals(listOf(notificationTag("me", "later")), f.rows().filter {
                it.notification.flags and Notification.FLAG_GROUP_SUMMARY == 0 }.map { it.tag },
                "停止中（00:00）に届いた行は出さず、停止の後に届いた行だけを出す")
        } finally {
            f.close()
        }
    }

    @Test @Config(sdk = [35])
    fun aPauseThatArrivesAlreadyExpiredHoldsTheRowsBeforeItsDeadlineUntilConfirmed() = runTest {
        // 端末に停止の終わりの記録がない。最初に受け取った停止が、端末の時計ではすでに期限を過ぎていた。
        val f = Fixture(backgroundScope, profileLoaded = false)
        val prefs = org.robolectric.RuntimeEnvironment.getApplication().getSharedPreferences("notification-pause", 0)
        try {
            val deadline = System.currentTimeMillis() - 60_000
            f.notifications.update(listOf(row("during")))
            f.app.presence.adoptProfile(obj("presence_override" to "auto", "dnd_until" to instant(deadline)))
            assertEquals(deadline, f.app.presence.own.value.expiredUnconfirmed)
            val after = rowAt("after", deadline + 1_000)
            f.notifications.update(listOf(row("during"), after))
            assertEquals(deadline, prefs.getLong("https://zoo.test|me", -1), "確かめていない期限も記録する")
            assertEquals(listOf(notificationTag("me", "after")), shownTags(f),
                "停止中（期限の前）に作られた行は、サーバーで終わりを確かめるまで出さない")
        } finally {
            f.close()
        }
    }

    @Test @Config(sdk = [35])
    fun heldRowsReadElsewhereDoNotPushUnreadRowsOutOfTheHold() = runTest {
        val f = Fixture(backgroundScope, profileLoaded = false)
        try {
            // 本人の設定を読む前に、上限まで新着を保留した。そのうち先頭以外は、ほかの端末で既読になった。
            val held = (0 until PausedArrivals.MAX_HELD).map { row("held-$it") }
            f.notifications.update(held)
            val read = listOf(held[0]) + held.drop(1).map { obj(*it.map { e -> e.key to e.value }.toTypedArray(), "is_read" to true) }
            f.notifications.update(read)
            // さらに新着が届いても、未読の先頭の行を押し出さない。
            f.notifications.update(read + row("next"))
            f.app.presence.adoptProfile(obj("presence_override" to "auto"))
            f.notifications.update(read + row("next"))
            assertEquals(setOf(notificationTag("me", "held-0"), notificationTag("me", "next")), shownTags(f).toSet())
        } finally {
            f.close()
        }
    }

    @Test @Config(sdk = [35])
    fun theServerTimeOfAnEarlyResumeEndsTheKnownPauseAndAnExpiryKeepsItsDeadline() = runTest {
        val f = Fixture(backgroundScope)
        val prefs = org.robolectric.RuntimeEnvironment.getApplication().getSharedPreferences("notification-pause", 0)
        fun known() = prefs.getLong("https://zoo.test|me", -1)
        fun at(text: String) = kotlinx.datetime.Instant.parse(text).toEpochMilliseconds()
        try {
            val first = System.currentTimeMillis() + 3_600_000
            f.app.presence.adoptProfile(obj("presence_override" to "auto",
                "dnd_until" to kotlinx.datetime.Instant.fromEpochMilliseconds(first).toString()))
            f.notifications.update(emptyList())
            assertEquals(first, known())
            // どの端末で再開しても、サーバーが返す再開の時刻（サーバーの時計）を終わりにする。
            f.app.presence.adoptProfile(obj("presence_override" to "auto", "dnd_resumed_at" to "2026-11-16T00:10:00Z"))
            val before = obj(*row("before").map { it.key to it.value }.toTypedArray(), "created_at" to "2026-11-16T00:09:59Z")
            val after = obj(*row("after").map { it.key to it.value }.toTypedArray(), "created_at" to "2026-11-16T00:10:00Z")
            f.notifications.update(listOf(before, after))
            assertEquals(at("2026-11-16T00:10:00Z"), known())
            assertEquals(listOf(notificationTag("me", "after")), f.rows().filter {
                it.notification.flags and Notification.FLAG_GROUP_SUMMARY == 0 }.map { it.tag },
                "再開より前に作られ、遅れて届いた行は出さない")
            // 次の停止が期限で終わったら（再開の時刻は null に戻る）、その期限を残す。
            val second = System.currentTimeMillis() - 60_000
            f.app.presence.adoptProfile(obj("presence_override" to "auto",
                "dnd_until" to kotlinx.datetime.Instant.fromEpochMilliseconds(second).toString()))
            f.notifications.update(emptyList())
            f.app.presence.adoptProfile(obj("presence_override" to "auto"))
            f.notifications.update(emptyList())
            assertEquals(second, known())
        } finally {
            f.close()
        }
    }

    private fun rowAt(id: String, at: Long) = obj(*row(id).map { it.key to it.value }.toTypedArray(),
        "created_at" to kotlinx.datetime.Instant.fromEpochMilliseconds(at).toString())

    private fun shownTags(f: Fixture) = f.rows().filter {
        it.notification.flags and Notification.FLAG_GROUP_SUMMARY == 0 }.map { it.tag }.sorted()

    @Test @Config(sdk = [35])
    fun rowsSyncedBeforeAResumeOnAnotherDeviceReachesThisDeviceNotifyOnceItDoes() = runTest {
        val f = Fixture(backgroundScope)
        try {
            val now = System.currentTimeMillis()
            f.app.presence.adoptProfile(obj("presence_override" to "auto", "profile_rev" to 5,
                "dnd_until" to kotlinx.datetime.Instant.fromEpochMilliseconds(now + 3_600_000).toString()))
            // ほかの端末が now に再開した。この端末の設定はまだ停止中のまま、再開の前後に作られた行が同期した。
            val rows = listOf(rowAt("during", now - 1_000), rowAt("after", now + 1_000))
            f.notifications.update(rows)
            assertTrue(shownTags(f).isEmpty(), "停止の終わりが分かるまで出さない")
            f.app.presence.adoptProfile(obj("presence_override" to "auto", "profile_rev" to 6,
                "dnd_resumed_at" to kotlinx.datetime.Instant.fromEpochMilliseconds(now).toString()))
            f.notifications.update(rows)
            assertEquals(listOf(notificationTag("me", "after")), shownTags(f),
                "再開の後に作られた行だけを、設定が届いたときに出す")
        } finally {
            f.close()
        }
    }

    @Test @Config(sdk = [35])
    fun afterAReconnectRowsSyncedBeforeTheOwnSettingsWaitForAPauseMadeOnAnotherDeviceMeanwhile() = runTest {
        val now = System.currentTimeMillis()
        val until = kotlinx.datetime.Instant.fromEpochMilliseconds(now + 3_600_000).toString()
        // 切断の間に、ほかの端末が通知を一時停止した（版 6）。戻った後の本人の設定の読み込みは遅い。
        var pausedElsewhere = false
        val gate = CompletableDeferred<Unit>()
        val f = Fixture(backgroundScope, engine = MockEngine { request ->
            if (request.method.value != "GET" || request.url.encodedPath != "/api/users/me/profile") {
                return@MockEngine respondError(io.ktor.http.HttpStatusCode.ServiceUnavailable)
            }
            if (!pausedElsewhere) return@MockEngine respond(obj("presence_override" to "auto", "profile_rev" to 5).toString())
            gate.await()
            respond(obj("presence_override" to "auto", "profile_rev" to 6, "dnd_until" to until).toString())
        })
        fun waitFor(done: () -> Boolean) {
            val end = System.currentTimeMillis() + 5_000
            while (!done() && System.currentTimeMillis() < end) {
                Thread.sleep(10)
                runCurrent()
            }
            assertTrue(done())
        }
        try {
            f.app.presence.start(online = true, visible = false, interactive = false)
            waitFor { f.app.presence.settingsRev == 5L }
            f.app.update(f.app.env.copy(online = false))
            runCurrent()
            pausedElsewhere = true
            f.app.update(f.app.env.copy(online = true), reconnect = true)
            runCurrent()
            // 通知の同期が名簿と本人の設定より先に終わった。切断前の設定（通知はオン）では出さない。
            val rows = listOf(rowAt("during", now + 1_000))
            f.notifications.update(rows)
            runCurrent()
            assertTrue(shownTags(f).isEmpty(), "今の接続で本人の設定を確かめるまで出さない")
            // 読めたら、停止中に作られた行は出さない。
            gate.complete(Unit)
            waitFor { f.app.presence.own.value.dndUntil != null && !f.app.presence.own.value.reconnectUnconfirmed }
            f.notifications.update(rows)
            runCurrent()
            assertTrue(shownTags(f).isEmpty())
        } finally {
            f.close()
        }
    }

    @Test @Config(sdk = [35])
    fun afterAReconnectRowsAreNotDroppedByThePauseFromBeforeTheDisconnectWhenAnotherDeviceResumedMeanwhile() = runTest {
        val now = System.currentTimeMillis()
        val until = kotlinx.datetime.Instant.fromEpochMilliseconds(now + 3_600_000).toString()
        val resumedAt = kotlinx.datetime.Instant.fromEpochMilliseconds(now).toString()
        // 切断の前は停止中（版 5）。切断の間に、ほかの端末が now に再開した（版 6）。戻った後の読み込みは遅い。
        var resumedElsewhere = false
        val gate = CompletableDeferred<Unit>()
        val f = Fixture(backgroundScope, engine = MockEngine { request ->
            if (request.method.value != "GET" || request.url.encodedPath != "/api/users/me/profile") {
                return@MockEngine respondError(io.ktor.http.HttpStatusCode.ServiceUnavailable)
            }
            if (!resumedElsewhere) {
                return@MockEngine respond(obj("presence_override" to "auto", "profile_rev" to 5, "dnd_until" to until).toString())
            }
            gate.await()
            respond(obj("presence_override" to "auto", "profile_rev" to 6, "dnd_resumed_at" to resumedAt).toString())
        })
        fun waitFor(done: () -> Boolean) {
            val end = System.currentTimeMillis() + 5_000
            while (!done() && System.currentTimeMillis() < end) {
                Thread.sleep(10)
                runCurrent()
            }
            assertTrue(done())
        }
        try {
            f.app.presence.start(online = true, visible = false, interactive = false)
            waitFor { f.app.presence.settingsRev == 5L }
            f.app.update(f.app.env.copy(online = false))
            runCurrent()
            resumedElsewhere = true
            f.app.update(f.app.env.copy(online = true), reconnect = true)
            runCurrent()
            // 通知の同期が先に終わった。切断前の停止では捨てず、確かめるまで保留する。
            val rows = listOf(rowAt("after", now + 1_000))
            f.notifications.update(rows)
            runCurrent()
            assertTrue(shownTags(f).isEmpty())
            gate.complete(Unit)
            waitFor { f.app.presence.own.value.dndResumedAt != null && !f.app.presence.own.value.reconnectUnconfirmed }
            f.notifications.update(rows)
            runCurrent()
            assertEquals(listOf(notificationTag("me", "after")), shownTags(f), "確かめた値（再開の後）で出す")
        } finally {
            f.close()
        }
    }

    @Test @Config(sdk = [35])
    fun aConfirmedSettingWithoutAPauseCutsAKnownEndThatIsStillAhead() = runTest {
        val f = Fixture(backgroundScope)
        val prefs = org.robolectric.RuntimeEnvironment.getApplication().getSharedPreferences("notification-pause", 0)
        try {
            // この端末は1時間の停止を知っていた。その間にほかの端末が期間を縮め、その停止は期限で終わった（停止も再開の
            // 時刻もない設定が届く）。
            val known = System.currentTimeMillis() + 3_600_000
            f.app.presence.adoptProfile(obj("presence_override" to "auto", "profile_rev" to 5,
                "dnd_until" to kotlinx.datetime.Instant.fromEpochMilliseconds(known).toString()))
            f.notifications.update(emptyList())
            assertEquals(known, prefs.getLong("https://zoo.test|me", -1))
            val confirmedAt = System.currentTimeMillis()
            f.app.presence.adoptProfile(obj("presence_override" to "auto", "profile_rev" to 7))
            f.notifications.update(emptyList())
            val end = prefs.getLong("https://zoo.test|me", -1)
            assertTrue(end in confirmedAt..System.currentTimeMillis(), "確かめた時刻まで縮める: $end")
            // その後に作られた行は出し、縮めた時刻より前（停止中だったかもしれない）の行は出さない。
            f.notifications.update(listOf(rowAt("before", confirmedAt - 60_000), rowAt("after", System.currentTimeMillis() + 60_000)))
            assertEquals(listOf(notificationTag("me", "after")), shownTags(f))
        } finally {
            f.close()
        }
    }

    @Test @Config(sdk = [35])
    fun aResyncThatStaysOnlineHoldsRowsUntilThePauseMadeElsewhereIsRead() = runTest {
        val now = System.currentTimeMillis()
        val until = kotlinx.datetime.Instant.fromEpochMilliseconds(now + 3_600_000).toString()
        var pausedElsewhere = false
        val gate = CompletableDeferred<Unit>()
        val f = Fixture(backgroundScope, engine = MockEngine { request ->
            if (request.method.value != "GET" || request.url.encodedPath != "/api/users/me/profile") {
                return@MockEngine respondError(io.ktor.http.HttpStatusCode.ServiceUnavailable)
            }
            if (!pausedElsewhere) return@MockEngine respond(obj("presence_override" to "auto", "profile_rev" to 5).toString())
            gate.await()
            respond(obj("presence_override" to "auto", "profile_rev" to 6, "dnd_until" to until).toString())
        })
        fun waitFor(done: () -> Boolean) {
            val end = System.currentTimeMillis() + 5_000
            while (!done() && System.currentTimeMillis() < end) {
                Thread.sleep(10)
                runCurrent()
            }
            assertTrue(done())
        }
        try {
            f.app.presence.start(online = true, visible = false, interactive = false)
            waitFor { f.app.presence.settingsRev == 5L }
            // オフラインにならずに同期を張り直した（回線の切り替え・前面への復帰）。その間にほかの端末で停止していた。
            pausedElsewhere = true
            f.app.update(f.app.env.copy(online = true), reconnect = true)
            runCurrent()
            val rows = listOf(rowAt("during", now + 1_000))
            f.notifications.update(rows)
            runCurrent()
            assertTrue(shownTags(f).isEmpty(), "今の接続で本人の設定を確かめるまで出さない")
            gate.complete(Unit)
            waitFor { f.app.presence.own.value.dndUntil != null && !f.app.presence.own.value.reconnectUnconfirmed }
            f.notifications.update(rows)
            runCurrent()
            assertTrue(shownTags(f).isEmpty())
        } finally {
            f.close()
        }
    }

    @Test @Config(sdk = [35])
    fun aHeldRowIsDecidedOnceTheRosterShowsANewerRevisionWhileThisDeviceStaysInFront() = runTest {
        val now = System.currentTimeMillis()
        var reads = 0
        val f = Fixture(backgroundScope, engine = MockEngine { request ->
            check(request.method.value == "GET" && request.url.encodedPath == "/api/users/me/profile")
            reads++
            respond(obj("presence_override" to "auto", "profile_rev" to 6,
                "dnd_resumed_at" to kotlinx.datetime.Instant.fromEpochMilliseconds(now).toString()).toString())
        })
        try {
            f.app.presence.adoptProfile(obj("presence_override" to "auto", "profile_rev" to 5,
                "dnd_until" to kotlinx.datetime.Instant.fromEpochMilliseconds(now + 3_600_000).toString()))
            runCurrent()
            // ほかの端末が now に再開した。この端末は前面のままで設定を読み直さず、再開の後に作られた行が同期した。
            val rows = listOf(rowAt("during", now - 1_000), rowAt("after", now + 1_000))
            f.notifications.update(rows)
            runCurrent()
            assertTrue(shownTags(f).isEmpty())
            assertEquals(0, reads, "名簿の版が設定の版と同じ間は読まない")
            // 名簿の本人の版が進んだ。保留している新着があるので、本人の設定を 1 回だけ読む。
            f.app.presence.noticeRev(6)
            runCurrent()
            val end = System.currentTimeMillis() + 5_000
            while (f.app.presence.own.value.dndResumedAt == null && System.currentTimeMillis() < end) {
                Thread.sleep(10)
                runCurrent()
            }
            assertEquals(now, f.app.presence.own.value.dndResumedAt)
            f.notifications.update(rows)
            assertEquals(listOf(notificationTag("me", "after")), shownTags(f))
            // 同じ版では読み直さない。
            f.app.presence.noticeRev(6)
            f.notifications.update(rows)
            runCurrent()
            assertEquals(1, reads)
        } finally {
            f.close()
        }
    }

    @Test @Config(sdk = [35])
    fun heldRowsOutliveADeadlineReachedOnThisDeviceUntilTheServerConfirmsTheEnd() = runTest {
        val now = System.currentTimeMillis()
        val resumedAt = now - 10_000
        var reads = 0
        val f = Fixture(backgroundScope, engine = MockEngine {
            reads++
            // 1 回目の読み込みは失敗する。
            if (reads == 1) return@MockEngine respond("{}", io.ktor.http.HttpStatusCode.ServiceUnavailable)
            respond(obj("presence_override" to "auto", "profile_rev" to 6,
                "dnd_resumed_at" to kotlinx.datetime.Instant.fromEpochMilliseconds(resumedAt).toString()).toString())
        })
        suspend fun TestScope.waitUntil(check: () -> Boolean) {
            val end = System.currentTimeMillis() + 5_000
            while (!check() && System.currentTimeMillis() < end) {
                Thread.sleep(10)
                runCurrent()
            }
        }
        try {
            // ほかの端末が resumedAt に早めに再開したが、この端末の設定はまだ期限 deadline までの停止のまま。
            // Fixture の準備の後に期限を決める（準備が遅くても、同期より先に期限切れにしない）。
            val deadline = System.currentTimeMillis() + 300
            f.app.presence.adoptProfile(obj("presence_override" to "auto", "profile_rev" to 5,
                "dnd_until" to kotlinx.datetime.Instant.fromEpochMilliseconds(deadline).toString()))
            val rows = listOf(rowAt("during", resumedAt - 1_000), rowAt("after", resumedAt + 1_000))
            f.notifications.update(rows)
            assertTrue(shownTags(f).isEmpty())
            // 再開の時刻を読む前に、この端末の時計で期限に達した。
            Thread.sleep(400)
            advanceTimeBy(1_000)
            runCurrent()
            assertEquals(deadline, f.app.presence.own.value.expiredUnconfirmed)
            f.notifications.update(rows)
            assertTrue(shownTags(f).isEmpty(), "期限より前の行は、サーバーで終わりを確かめるまで捨てずに保留する")
            waitUntil { reads == 1 }
            runCurrent()
            assertEquals(1, reads, "期限ごとに 1 回だけ読む")
            // 読み込みに失敗したら保留したまま、同じ期限では繰り返さない。
            f.notifications.update(rows)
            runCurrent()
            assertTrue(shownTags(f).isEmpty())
            assertEquals(1, reads)
            // 次に読めたとき（前面への復帰など）に判断する。
            // 実際の通信の応答を待つ間に、テストの仮想時計で読み込みの期限（15秒）を進めない。
            backgroundScope.launch { f.app.presence.loadOwn(fresh = true) }
            waitUntil { f.app.presence.own.value.dndResumedAt != null }
            assertNull(f.app.presence.own.value.expiredUnconfirmed)
            f.notifications.update(rows)
            assertEquals(listOf(notificationTag("me", "after")), shownTags(f))
        } finally {
            f.close()
        }
    }

    /** 本人の設定の GET に [answer] を返す Fixture。読んだ回数を [reads] で数える。 */
    private class ProfileServer(val answer: (Int) -> String?) {
        var reads = 0
        val engine = MockEngine { request ->
            check(request.method.value == "GET" && request.url.encodedPath == "/api/users/me/profile")
            val body = answer(++reads) ?: return@MockEngine respond("{}", io.ktor.http.HttpStatusCode.ServiceUnavailable)
            respond(body)
        }
    }

    private suspend fun TestScope.awaitReal(check: () -> Boolean) {
        val end = System.currentTimeMillis() + 5_000
        while (!check() && System.currentTimeMillis() < end) {
            Thread.sleep(10)
            runCurrent()
        }
        // 待つ条件が期限までに成り立たなければ失敗にする（確かめる処理が終わらない回帰を見逃さない）。
        assertTrue(check(), "5秒待っても待つ条件が成り立たない")
    }

    private fun instant(at: Long) = kotlinx.datetime.Instant.fromEpochMilliseconds(at).toString()

    @Test @Config(sdk = [35])
    fun rowsSyncedAfterTheDeadlineButBeforeTheTimerWaitForTheServer() = runTest {
        val now = System.currentTimeMillis()
        val resumedAt = now - 10_000
        val server = ProfileServer { obj("presence_override" to "auto", "profile_rev" to 6,
            "dnd_resumed_at" to instant(resumedAt)).toString() }
        val f = Fixture(backgroundScope, engine = server.engine)
        try {
            // Fixture の準備の後に期限を決める（準備が遅くても、同期より先に期限切れにしない）。
            val deadline = System.currentTimeMillis() + 300
            f.app.presence.adoptProfile(obj("presence_override" to "auto", "profile_rev" to 5, "dnd_until" to instant(deadline)))
            // 期限を過ぎたが、端末のタイマーはまだ動いていない（仮想時間を進めない）。
            Thread.sleep(400)
            assertEquals(deadline, f.app.presence.own.value.dndUntil)
            assertNull(f.app.presence.own.value.expiredUnconfirmed)
            val rows = listOf(rowAt("during", resumedAt - 1_000), rowAt("after", resumedAt + 1_000), rowAt("later", deadline + 1))
            f.notifications.update(rows)
            assertEquals(listOf(notificationTag("me", "later")), shownTags(f), "期限以後の行はすぐに出し、期限前の行は保留する")
            awaitReal { f.app.presence.own.value.dndResumedAt != null }
            assertEquals(1, server.reads)
            f.notifications.update(rows)
            assertEquals(listOf(notificationTag("me", "after"), notificationTag("me", "later")), shownTags(f))
        } finally {
            f.close()
        }
    }

    @Test @Config(sdk = [35])
    fun aProfileReadBeforeTheDeadlineThatArrivesAfterItDoesNotConfirmTheEnd() = runTest {
        val now = System.currentTimeMillis()
        val resumedAt = now - 10_000
        val deadline = now - 1_000
        val server = ProfileServer { obj("presence_override" to "auto", "profile_rev" to 6,
            "dnd_resumed_at" to instant(resumedAt)).toString() }
        val f = Fixture(backgroundScope, engine = server.engine)
        try {
            f.app.presence.adoptProfile(obj("presence_override" to "auto", "profile_rev" to 4,
                "dnd_until" to instant(deadline + 3_600_000)))
            val rows = listOf(rowAt("during", resumedAt - 1_000), rowAt("after", resumedAt + 1_000))
            f.notifications.update(rows)
            // 期限前に読んだ（dnd_until を含む）応答が、期限の後に届いた。終わりは確かめていない。
            f.app.presence.adoptProfile(obj("presence_override" to "auto", "profile_rev" to 5, "dnd_until" to instant(deadline)))
            assertEquals(deadline, f.app.presence.own.value.expiredUnconfirmed)
            f.notifications.update(rows)
            assertTrue(shownTags(f).isEmpty())
            awaitReal { f.app.presence.own.value.dndResumedAt != null }
            assertEquals(1, server.reads)
            f.notifications.update(rows)
            assertEquals(listOf(notificationTag("me", "after")), shownTags(f))
        } finally {
            f.close()
        }
    }

    @Test @Config(sdk = [35])
    fun aPauseConfirmedToHaveRunToItsDeadlineDropsTheRowsBeforeIt() = runTest {
        val server = ProfileServer { obj("presence_override" to "auto", "profile_rev" to 5).toString() }
        val f = Fixture(backgroundScope, engine = server.engine)
        try {
            // Fixture の準備の後に期限を決める（準備が遅くても、同期より先に期限切れにしない）。
            val deadline = System.currentTimeMillis() + 300
            f.app.presence.adoptProfile(obj("presence_override" to "auto", "profile_rev" to 5, "dnd_until" to instant(deadline)))
            Thread.sleep(400)
            advanceTimeBy(1_000)
            runCurrent()
            val rows = listOf(rowAt("during", deadline - 1_000))
            f.notifications.update(rows)
            assertTrue(shownTags(f).isEmpty())
            // 期限の後に読んだ応答に dnd_until も dnd_resumed_at もない（期限まで停止していた）。
            awaitReal { f.app.presence.own.value.expiredUnconfirmed == null }
            assertEquals(1, server.reads)
            f.notifications.update(rows + rowAt("next", deadline + 1_000))
            assertEquals(listOf(notificationTag("me", "next")), shownTags(f), "停止中の行は捨て、後の行だけを出す")
        } finally {
            f.close()
        }
    }

    @Test @Config(sdk = [35])
    fun rowsThatAreNotDeviceNotificationsDoNotPushHeldRowsOut() = runTest {
        val f = Fixture(backgroundScope)
        try {
            val now = System.currentTimeMillis()
            f.app.presence.adoptProfile(obj("presence_override" to "auto", "profile_rev" to 5,
                "dnd_until" to kotlinx.datetime.Instant.fromEpochMilliseconds(now + 3_600_000).toString()))
            val target = rowAt("after", now + 1_000)
            f.notifications.update(listOf(target))
            // OS 通知の対象外の行（アプリ内だけの通知）が保留の上限を超えて届いた。
            val inApp = (0..PausedArrivals.MAX_HELD).map {
                obj(*rowAt("in-app-$it", now + 2_000).map { e -> e.key to e.value }.toTypedArray(), "in_app_only" to true)
            }
            f.notifications.update(listOf(target) + inApp)
            f.app.presence.adoptProfile(obj("presence_override" to "auto", "profile_rev" to 6,
                "dnd_resumed_at" to kotlinx.datetime.Instant.fromEpochMilliseconds(now).toString()))
            f.notifications.update(listOf(target) + inApp)
            assertEquals(listOf(notificationTag("me", "after")), shownTags(f))
        } finally {
            f.close()
        }
    }

    @Test
    fun onlyRowsWaitingForADecisionAreCapped() {
        val rows = (0..PausedArrivals.MAX_HELD).map { obj("id" to "n$it", "created_at" to "2026-11-16T01:00:00Z") }
        // 判断できるときは、上限を超える件数でも捨てずに判断する。
        assertEquals(rows.size, PausedArrivals().admit(rows, loaded = true, paused = false, pauseEnd = null, now = 0).size)
        // 保留する間だけ上限を当て、古く届いた行から捨てる。
        val held = PausedArrivals()
        assertTrue(held.admit(rows, loaded = true, paused = true, pauseEnd = null, now = 0).isEmpty())
        val admitted = held.admit(emptyList(), loaded = true, paused = false, pauseEnd = null, now = 0)
        assertEquals(PausedArrivals.MAX_HELD, admitted.size)
        assertEquals("n1", admitted.first().text("id"))
    }

    @Test @Config(sdk = [35])
    fun rowsSyncedBeforeTheResponseToAResumeOnThisDeviceNotifyOnceItArrives() = runTest {
        val resumedAt = System.currentTimeMillis()
        val answer = CompletableDeferred<Unit>()
        val f = Fixture(backgroundScope, engine = MockEngine {
            answer.await()
            respond(obj("presence_override" to "auto", "profile_rev" to 6,
                "dnd_resumed_at" to kotlinx.datetime.Instant.fromEpochMilliseconds(resumedAt).toString()).toString())
        })
        try {
            f.app.presence.adoptProfile(obj("presence_override" to "auto", "profile_rev" to 5,
                "dnd_until" to kotlinx.datetime.Instant.fromEpochMilliseconds(resumedAt + 3_600_000).toString()))
            val resume = launch(Dispatchers.Default) { f.app.presence.pauseNotifications(null) }
            // 再開の保存の応答より先に、再開の後に作られた行が同期した。
            val rows = listOf(rowAt("during", resumedAt - 1_000), rowAt("after", resumedAt + 1_000))
            f.notifications.update(rows)
            assertTrue(shownTags(f).isEmpty())
            answer.complete(Unit)
            resume.join()
            f.notifications.update(rows)
            assertEquals(listOf(notificationTag("me", "after")), shownTags(f))
        } finally {
            answer.complete(Unit)
            f.close()
        }
    }

    @Test @Config(sdk = [35])
    fun rowsSyncedWhileAPauseIsBeingSavedWaitForItsAnswer() = runTest {
        val pausedAt = System.currentTimeMillis()
        val answer = CompletableDeferred<Unit>()
        val f = Fixture(backgroundScope, engine = MockEngine {
            answer.await()
            respond(obj("presence_override" to "auto", "profile_rev" to 6,
                "dnd_until" to kotlinx.datetime.Instant.fromEpochMilliseconds(pausedAt + 3_600_000).toString()).toString())
        })
        try {
            f.app.presence.adoptProfile(obj("presence_override" to "auto", "profile_rev" to 5))
            val pause = launch(Dispatchers.Default) { f.app.presence.pauseNotifications(pausedAt + 3_600_000) }
            // サーバーで停止が確定してから応答が届くまでに、新着が同期した。停止前の設定では出さず、応答を待つ。
            withTimeout(5_000) { while (!f.app.presence.own.value.pauseUnsettled) yield() }
            val rows = listOf(rowAt("during", pausedAt + 1_000))
            f.notifications.update(rows)
            assertTrue(shownTags(f).isEmpty())
            answer.complete(Unit)
            pause.join()
            // 停止中に作られた行と分かったので、出さない。
            f.notifications.update(rows)
            assertTrue(shownTags(f).isEmpty())
        } finally {
            answer.complete(Unit)
            f.close()
        }
    }

    @Test @Config(sdk = [35])
    fun aStaleSaveAnswerKeepsRowsHeldUntilTheReadOfTheRosterRevisionArrives() = runTest {
        val pausedAt = System.currentTimeMillis()
        val until = kotlinx.datetime.Instant.fromEpochMilliseconds(pausedAt + 3_600_000).toString()
        val patched = CompletableDeferred<Unit>()
        val read = CompletableDeferred<Unit>()
        val f = Fixture(backgroundScope, engine = MockEngine { request ->
            if (request.method.value == "PATCH") {
                patched.await()
                respond(obj("presence_override" to "auto", "profile_rev" to 6, "dnd_until" to until).toString())
            } else {
                read.await()
                respond(obj("presence_override" to "auto", "profile_rev" to 7, "dnd_until" to until).toString())
            }
        })
        try {
            f.app.presence.adoptProfile(obj("presence_override" to "auto", "profile_rev" to 5))
            // 版 5（通知はオン）から停止を保存する（版 6）。その応答より先に、ほかの端末のステータスの変更（版 7）が
            // 名簿に届き、版 7 の読み込みは遅い。
            val pause = launch(Dispatchers.Default) { f.app.presence.pauseNotifications(pausedAt + 3_600_000) }
            withTimeout(5_000) { while (!f.app.presence.own.value.pauseUnsettled) yield() }
            f.app.presence.noticeRev(7)
            patched.complete(Unit)
            pause.join()
            // 版 6 の応答は捨てた。版 5 の設定（オン）で停止中の新着を出さず、版 7 を読むまで保留する。
            val rows = listOf(rowAt("during", pausedAt + 1_000))
            f.notifications.update(rows)
            assertTrue(shownTags(f).isEmpty())
            read.complete(Unit)
            awaitReal { f.app.presence.settingsRev == 7L }
            f.notifications.update(rows)
            assertTrue(shownTags(f).isEmpty(), "版 7 の設定で停止中と分かったので出さない")
        } finally {
            patched.complete(Unit)
            read.complete(Unit)
            f.close()
        }
    }

    @Test @Config(sdk = [35])
    fun rowsCreatedDuringAKnownPauseThatSyncLateNeverNotify() = runTest {
        val pauseEnd = kotlinx.datetime.Instant.parse("2026-11-16T00:30:00Z").toEpochMilliseconds()
        org.robolectric.RuntimeEnvironment.getApplication().getSharedPreferences("notification-pause", 0).edit()
            .putLong("https://zoo.test|me", pauseEnd).commit()
        val f = Fixture(backgroundScope)
        try {
            // 設定を読んだ後に、停止中（00:00）に作られた行が遅れて届いた。停止の後（01:00）の行だけを出す。
            val later = obj(*row("later").map { it.key to it.value }.toTypedArray(), "created_at" to "2026-11-16T01:00:00Z")
            f.notifications.update(listOf(row("during"), later))
            assertEquals(listOf(notificationTag("me", "later")), f.rows().filter {
                it.notification.flags and Notification.FLAG_GROUP_SUMMARY == 0 }.map { it.tag })
        } finally {
            f.close()
        }
    }

    @Test @Config(sdk = [35])
    fun rowsHeldBeforeTheProfileIsReadNotifyOnceItShowsNoPause() = runTest {
        val f = Fixture(backgroundScope, profileLoaded = false)
        try {
            f.notifications.update(listOf(row("held")))
            assertTrue(f.rows().isEmpty())
            f.app.presence.adoptProfile(obj("presence_override" to "auto"))
            f.notifications.update(listOf(row("held")))
            assertEquals(listOf(notificationTag("me", "held")), f.rows().filter {
                it.notification.flags and Notification.FLAG_GROUP_SUMMARY == 0 }.map { it.tag })
        } finally {
            f.close()
        }
    }

    @Test @Config(sdk = [35])
    fun pushConfigurationIsSharedUntilTheConnectionChangesAndLateRegistrationIsIgnored() = runTest {
        val first = CompletableDeferred<Unit>()
        var checks = 0
        val engine = MockEngine(MockEngineConfig().apply {
            dispatcher = StandardTestDispatcher(testScheduler)
            addHandler { request ->
                check(request.url.encodedPath == "/api/push/config")
                val number = ++checks
                when (number) {
                    1 -> withContext(NonCancellable) { first.await() }
                    3 -> return@addHandler respond("{}", io.ktor.http.HttpStatusCode.Forbidden)
                }
                respond(obj("fcmProjectId" to "project-$number", "fcmAtomicRegistration" to true).toString())
            }
        })
        val f = Fixture(backgroundScope, engine = engine)
        shadowOf(f.activity.application).denyPermissions(Manifest.permission.POST_NOTIFICATIONS)
        val push = f.registerPush()
        try {
            runCurrent()
            assertEquals(1, checks)
            f.app.update(f.app.env, reconnect = true)
            runCurrent()
            assertEquals(2, checks)
            first.complete(Unit)
            push.refresh()
            runCurrent()
            assertEquals(2, checks)
            f.app.update(f.app.env, reconnect = true)
            runCurrent()
            assertEquals(3, checks)
            push.refresh()
            runCurrent()
            assertEquals(4, checks)
            push.forget()
            f.app.update(f.app.env, reconnect = true)
            runCurrent()
            assertEquals(4, checks)
        } finally {
            first.complete(Unit)
            push.close()
            f.close()
        }
    }

    @Test @Config(sdk = [35])
    fun inAppOnlyRowsDoNotCreateOrReplaceDeviceNotifications() = runTest {
        val f = Fixture(backgroundScope)
        try {
            val quiet = obj(*row("quiet").map { it.key to it.value }.toTypedArray(), "in_app_only" to "true")
            val keyword = obj(*row("inbox", kind = "keyword").map { it.key to it.value }.toTypedArray(), "in_app_only" to true)
            f.notifications.update(listOf(quiet, keyword))
            assertTrue(f.rows().isEmpty())
            f.notifications.update(listOf(quiet, row("normal", kind = "keyword")))
            assertEquals(notificationTag("me", "normal"), f.rows().single().tag)
            f.notifications.update(listOf(quiet))
            assertTrue(f.rows().isEmpty())
        } finally {
            f.close()
        }
    }

    @Test @Config(sdk = [35])
    fun openingAPlainRowCannotExposeAnEncryptedConversation() = runTest {
        val channel = java.util.UUID.randomUUID().toString()
        val row = obj("id" to channel, "channel_name" to "private", "encrypted" to false)
        val fixture = Fixture(backgroundScope, channels = listOf(row))
        try {
            val context = fixture.activity
            val store = PushBinding(context)
            val account = ShareAccount("https://zoo.test", "me")
            store.syncConversations(store.bind(account.server, "me"), mapOf(channel to ConversationKind.Channel))
            fun open(records: EncryptionRecords): CharSequence? {
                context.recordConversation(account, row, "private", fixture.app.hideConversation(channel, records))
                return context.getSystemService(android.content.pm.ShortcutManager::class.java).dynamicShortcuts.single().shortLabel
            }
            assertEquals("Zoo", open(EncryptionRecords.Loading))
            fixture.app.rememberEncryptedChannel(channel)
            assertEquals("Zoo", open(EncryptionRecords.Loaded))
        } finally { fixture.close() }
    }

    private enum class RefreshOwner { Reply, Sync, Restore, Locked }

    @Test fun expiredRunningSessionPreservesUnsentPushReply() = checkExpiredReply(RefreshOwner.Reply)

    @Test fun replyWaitingForAnotherRequestToRefreshPreservesDraft() = checkExpiredReply(RefreshOwner.Sync)

    @Test fun replyWaitingForSessionRestorePreservesDraft() = checkExpiredReply(RefreshOwner.Restore)

    @Test fun timedOutReplySurvivesSlowRefreshFailure() = checkExpiredReply(RefreshOwner.Sync, slow = true)

    @Test fun timedOutReplySurvivesSlowRestoreFailure() = checkExpiredReply(RefreshOwner.Restore, slow = true)

    @Test fun replyWaitingForActionLockSurvivesExpiry() = checkExpiredReply(RefreshOwner.Locked)

    private fun checkExpiredReply(owner: RefreshOwner, slow: Boolean = false) = runTest {
        val f = Fixture(backgroundScope)
        val base = f.app.config.apiBaseUrl
        val push = PushBinding(f.activity)
        val binding = push.bind(base, "me")
        val refreshing = CompletableDeferred<Unit>()
        val release = CompletableDeferred<Unit>()
        val http = HttpClient(MockEngine(MockEngineConfig().apply {
            dispatcher = StandardTestDispatcher(testScheduler)
            addHandler { request ->
                if (request.url.encodedPath == "/token") {
                    refreshing.complete(Unit)
                    release.await()
                    respond("{}", io.ktor.http.HttpStatusCode.ServiceUnavailable)
                } else respond("""{"issuer":"https://id.test","token_endpoint":"https://id.test/token"}""")
            }
        }))
        try {
            val auth = DeviceAuth(http, onExpired = { push.forgetAll(expired = true) })
            if (owner != RefreshOwner.Restore) {
                auth.acceptBrowserLogin(LoginConnection(base, "https://id.test", "client", "$base/api"),
                    BrowserAuthorization("https://id.test/token",
                        obj("access_token" to "old", "refresh_token" to "once", "expires_in" to 1)))
            }
            fun uuid() = java.util.UUID.randomUUID().toString()
            val channel = uuid()
            showPushNotification(f.activity, mapOf("binding" to binding, "userId" to "me", "channelId" to channel,
                "tag" to "zoo-${uuid()}", "notificationType" to "mention", "body" to "post",
                "canReply" to "true", "url" to "/channels/$channel?message=${uuid()}"))
            val action = f.rows().single().notification.actions.single { it.remoteInputs != null }
            val intent = Intent(shadowOf(action.actionIntent).savedIntent)
            android.app.RemoteInput.addResultsToIntent(action.remoteInputs, intent,
                Bundle().apply { putCharSequence("reply", "draft") })
            val store = savedPushLogin(f.activity, "me", base)
            supervisorScope {
                val running = PushActionSession(f.app, http, auth)
                val sessions = SharedSession<PushActionSession>(this, push::identity) {}
                val renewal = when (owner) {
                    RefreshOwner.Reply -> null
                    RefreshOwner.Sync, RefreshOwner.Locked -> async { auth.headers() }
                    RefreshOwner.Restore -> sessions.acquire {
                        auth.restore("https://id.test", "client", "$base/api", "saved")
                        running
                    }.second
                }
                if (renewal != null) refreshing.await()
                // Enter headers() or existing() before the failed refresh clears the binding.
                val lock = kotlinx.coroutines.sync.Mutex(locked = owner == RefreshOwner.Locked)
                val reply = async(start = CoroutineStart.UNDISPATCHED) {
                    receivePushAction(f.activity, intent, store, lock, existing = {
                        if (owner == RefreshOwner.Restore) sessions.existing() else running
                    })
                }
                if (slow) advanceTimeBy(9_000)
                release.complete(Unit)
                if (renewal != null) assertTrue(assertFailsWith<LoginFailure> { renewal.await() }.requiresLogin)
                if (owner == RefreshOwner.Locked) lock.unlock()
                reply.await()
            }

            assertFalse(push.matches(binding, "me"))
            val failure = f.rows().single().notification
            assertEquals("draft", failure.extras.getCharSequence(Notification.EXTRA_TEXT))
            assertEquals(f.activity.appText("android.login.sessionExpired"),
                failure.extras.getCharSequence(Notification.EXTRA_TITLE))
            assertEquals(Notification.VISIBILITY_PRIVATE, failure.visibility)
        } finally { http.close(); f.close() }
    }

    @Test fun mixedSummaryKeepsPushChildrenWhenSynchronizedChildrenAreRead() = runTest {
        val f = Fixture(backgroundScope, initialNotifications = null)
        val binding = PushBinding(f.activity).bind("https://zoo.test", "me")
        fun uuid() = java.util.UUID.randomUUID().toString()
        val channel = uuid()
        try {
            val retained = List(2) {
                val id = uuid()
                showPushNotification(f.activity, mapOf("binding" to binding, "userId" to "me",
                    "tag" to "zoo-$id", "notificationType" to "mention", "body" to "push",
                    "url" to "/channels/$channel?message=${uuid()}"))
                row(id, channel)
            }
            f.notifications.update(retained)
            f.notifications.update(retained + List(2) { row(uuid(), channel) })
            assertEquals(4, f.summary().notification.number)
            assertEquals(4, f.summary().notification.extras.getCharSequenceArray(Notification.EXTRA_TEXT_LINES)?.size)
            f.notifications.update(retained)
            assertEquals(2, f.summary().notification.number)
            assertEquals(3, f.rows().size)
        } finally { f.close() }
    }

    @Test fun restoringKeepsThePushSummaryUntilItsLastUnreadChildIsGone() = runTest {
        val f = Fixture(backgroundScope, initialNotifications = null)
        val binding = PushBinding(f.activity).bind("https://zoo.test", "me")
        val channel = java.util.UUID.randomUUID().toString()
        val rows = List(2) {
            val id = java.util.UUID.randomUUID().toString()
            showPushNotification(f.activity, mapOf("binding" to binding, "userId" to "me",
                "tag" to "zoo-$id", "notificationType" to "mention",
                "url" to "/channels/$channel?message=${java.util.UUID.randomUUID()}"))
            row(id, channel)
        }
        val restored = AndroidNotifications(f.activity, f.app)
        try {
            assertEquals(2, f.summary().notification.number)
            restored.update(rows.take(1))
            assertEquals(1, f.summary().notification.number)
            restored.update(emptyList())
            assertTrue(f.rows().isEmpty())
        } finally { restored.close(); f.close() }
    }

    @Test fun timedOutPushReplyRefreshesTheActionAndSuccessfulRetryClearsTheDraft() = runTest {
        fun uuid() = java.util.UUID.randomUUID().toString()
        val id = uuid()
        val channel = uuid()
        val message = uuid()
        val f = Fixture(backgroundScope)
        val base = f.app.config.apiBaseUrl
        val binding = PushBinding(f.activity).bind(base, "me")
        val store = savedPushLogin(f.activity, "me", base)
        val slow = HttpClient(MockEngine(MockEngineConfig().apply {
            dispatcher = StandardTestDispatcher(testScheduler)
            addHandler { awaitCancellation() }
        }))
        val requests = mutableListOf<String>()
        val retry = HttpClient(MockEngine { request ->
            val path = request.url.encodedPath
            requests += path
            if (path == "/api/channels/$channel") respond("""{"id":"$channel","encrypted":false}""")
            else respond("{}")
        })
        try {
            val auth = DeviceAuth(slow)
            auth.acceptBrowserLogin(LoginConnection(base, "https://id.test", "client", "$base/api"),
                BrowserAuthorization("https://id.test/token", obj("access_token" to "valid", "expires_in" to 3600)))
            showPushNotification(f.activity, mapOf("binding" to binding, "userId" to "me",
                "tag" to "zoo-$id", "notificationType" to "mention", "channelId" to channel,
                "canReply" to "true", "isRoot" to "true", "url" to "/channels/$channel?message=$message"))
            fun original() = f.rows().single { it.tag == notificationTag("me", id) }.notification
            suspend fun reply(http: HttpClient) {
                val action = original().actions.single { it.remoteInputs != null }
                val intent = Intent(shadowOf(action.actionIntent).savedIntent)
                android.app.RemoteInput.addResultsToIntent(action.remoteInputs, intent,
                    Bundle().apply { putCharSequence("reply", "draft") })
                receivePushAction(f.activity, intent, store, existing = { PushActionSession(f.app, http, auth) })
            }
            reply(slow)
            assertEquals(8_000L, currentTime)
            assertEquals("draft", f.rows().single { it.tag.startsWith("zoo:me:unsent:") }
                .notification.extras.getCharSequence(Notification.EXTRA_TEXT))
            assertEquals(f.activity.appText("common.writeError"), original().extras.getCharSequence(Notification.EXTRA_TEXT))
            runBlocking { reply(retry) }
            assertEquals(listOf("/api/channels/$channel", "/api/messages", "/api/notifications/$id/read"), requests)
            assertTrue(f.rows().isEmpty())
        } finally { slow.close(); retry.close(); f.close() }
    }

    @Test fun synchronizedReplacementDuringPostStillMarksReadAndKeepsReplyStateOnFailure() = runTest {
        val f = Fixture(backgroundScope)
        val binding = PushBinding(f.activity).bind("https://zoo.test", "me")
        val id = java.util.UUID.randomUUID().toString()
        val channel = java.util.UUID.randomUUID().toString()
        val message = java.util.UUID.randomUUID().toString()
        try {
            showPushNotification(f.activity, mapOf("binding" to binding, "userId" to "me",
                "tag" to "zoo-$id", "notificationType" to "mention", "channelId" to channel,
                "canReply" to "true", "isRoot" to "true", "url" to "/channels/$channel?message=$message"))
            val reply = f.rows().single().notification.actions.single { it.remoteInputs != null }
            val intent = Intent(shadowOf(reply.actionIntent).savedIntent)
            android.app.RemoteInput.addResultsToIntent(reply.remoteInputs, intent,
                Bundle().apply { putCharSequence("reply", "hello") })
            var patched = false
            runBlocking {
                receivePushAction(f.activity, intent, savedPushLogin(f.activity, "me", "https://zoo.test")) {
                    MockEngine { request ->
                        when (val path = request.url.encodedPath) {
                            "/.well-known/openid-configuration" -> respond("""{"issuer":"https://id.example","token_endpoint":"https://id.example/token"}""")
                            "/token" -> respond("""{"access_token":"access","refresh_token":"rotated","expires_in":3600}""")
                            "/api/users/me" -> respond("""{"id":"me"}""")
                            "/api/channels/$channel" -> respond("""{"id":"$channel","encrypted":false}""")
                            "/api/messages" -> {
                                f.notifications.update(listOf(row(id, channel)))
                                respond("{}")
                            }
                            "/api/notifications/$id/read" -> {
                                patched = true
                                respond("{}", io.ktor.http.HttpStatusCode.InternalServerError)
                            }
                            else -> fail(path)
                        }
                    }
                }
            }
            assertTrue(patched)
            val updated = f.rows().single().notification
            assertTrue(updated.extras.getBoolean(PUSH_REPLIED))
            assertEquals("notifications.readError", updated.extras.getCharSequence(Notification.EXTRA_TEXT))
            assertNull(updated.actions.single().remoteInputs)
        } finally { f.close() }
    }

    @Test fun conversationReadCancelsDecryptedPushAfterSyncRepostsIt() = runTest {
        val f = Fixture(backgroundScope)
        val store = PushBinding(f.activity)
        val binding = store.bind("https://zoo.test", "me")
        fun uuid() = java.util.UUID.randomUUID().toString()
        val channel = uuid()
        val message = uuid()
        val id = uuid()
        val account = mapOf("binding" to binding, "userId" to "me")
        try {
            showPushNotification(f.activity, account + mapOf(
                "tag" to "zoo-$id", "url" to "/channels/$channel?message=$message", "notificationType" to "mention",
            ), decryptedBody = "復号した本文")
            f.notifications.update(listOf(obj(*row(id, channel).map { it.key to it.value }.toTypedArray(),
                "message_id" to message, "display_data" to obj("message" to obj("root_at" to 1900000000000L)))))
            val reposted = f.rows().single().notification
            assertFalse(reposted.actions.isNullOrEmpty())
            assertEquals("復号した本文", reposted.extras.getString(PUSH_DECRYPTED_BODY))
            showPushNotification(f.activity, account + mapOf(
                "notificationType" to "notification_read", "channelId" to channel,
                "messageId" to message, "readThrough" to (reposted.`when` - 1).toString(),
            ))
            assertTrue(f.rows().isEmpty())
        } finally {
            store.clear(binding)
            f.close()
        }
    }

    @Test fun conversationReadBeforeSyncOnlySuppressesOlderRootPosts() = runTest {
        val f = Fixture(backgroundScope)
        val store = PushBinding(f.activity)
        val binding = store.bind("https://zoo.test", "me")
        fun uuid() = java.util.UUID.randomUUID().toString()
        val channel = uuid()
        val account = mapOf("binding" to binding, "userId" to "me")
        val read = account + mapOf("notificationType" to "notification_read", "channelId" to channel, "messageId" to uuid())
        fun notice(at: Long?, kind: String = "mention", room: String = channel) = obj(
            "id" to uuid(), "channel_id" to room, "message_id" to uuid(), "notification_type" to kind,
            "created_at" to "2026-11-16T00:00:00Z", "is_read" to false,
            "display_data" to obj("message" to obj("root_at" to at)),
        )
        try {
            showPushNotification(f.activity, read + ("readThrough" to "2000"))
            showPushNotification(f.activity, read + ("readThrough" to "1000"))
            val old = notice(2000)
            val kept = listOf(notice(2001), notice(null), notice(null, "reply"), notice(1500, "reaction"), notice(1500, room = uuid()))
            f.notifications.update(kept + old)
            showPushNotification(f.activity, account + mapOf(
                "notificationType" to "mention", "tag" to "zoo-${old.text("id")}", "isRoot" to "true",
                "messageAt" to "2000", "url" to "/channels/$channel?message=${old.text("message_id")}",
            ))
            fun children() = f.rows().filter { it.notification.flags and Notification.FLAG_GROUP_SUMMARY == 0 }
            assertEquals(kept.map { notificationTag("me", it.text("id")) }.toSet(), children().map { it.tag }.toSet())
            showPushNotification(f.activity, read + ("readThrough" to "2001"))
            assertEquals(kept.drop(1).map { notificationTag("me", it.text("id")) }.toSet(), children().map { it.tag }.toSet())
        } finally {
            store.clear(binding)
            f.close()
        }
    }

    @Test @Config(sdk = [35])
    fun syncedReadHidesTheNotificationWhileKeepingTheConversationOpen() = runTest {
        val context = org.robolectric.RuntimeEnvironment.getApplication()
        val store = PushBinding(context)
        val binding = store.bind("https://zoo.test", "me")
        val channel = java.util.UUID.randomUUID().toString()
        store.syncConversations(binding, mapOf(channel to ConversationKind.Channel))
        val f = Fixture(backgroundScope)
        try {
            f.notifications.update(listOf(row("first", channel)))
            val firstTag = f.rows().single().tag
            f.notifications.update(listOf(row("first", channel), row("second", channel)))
            val notice = f.rows().single()
            assertEquals(firstTag, notice.tag)
            assertEquals("second", notice.notification.extras.getString(CONVERSATION_NOTICE))
            assertEquals(ConversationTarget(binding, channel).id, notice.notification.shortcutId)
            assertNotNull(notice.notification.bubbleMetadata)
            notice.notification.flags = notice.notification.flags or Notification.FLAG_BUBBLE
            f.manager.notify(notice.tag, 0, notice.notification)
            f.notifications.update(emptyList())
            assertTrue(f.rows().single().notification.bubbleMetadata!!.isNotificationSuppressed)
        } finally {
            f.close()
            store.forgetAll()
        }
    }

    @Test @Config(sdk = [35])
    fun ordinaryPostRetainsUnreadMentionAndReplyUntilTheirReceiptsArrive() = runTest {
        val store = PushBinding(org.robolectric.RuntimeEnvironment.getApplication())
        val binding = store.bind("https://zoo.test", "me")
        val channel = java.util.UUID.randomUUID().toString()
        store.syncConversations(binding, mapOf(channel to ConversationKind.Channel))
        val f = Fixture(backgroundScope)
        try {
            val mention = row("mention", channel)
            val reply = row("reply", channel, kind = "reply")
            val post = row("post", channel, kind = "channel_message")
            fun checkNotice(expected: String, vararg ids: String) {
                val notice = f.rows().single().notification
                assertEquals("zoo.$expected", notice.channelId)
                assertEquals(ids.map { "body-$it" }, notice.conversationMessages().map { it.text.toString() })
                assertNotNull(notice.actions.first().actionIntent)
            }
            f.notifications.update(listOf(mention))
            f.notifications.update(listOf(mention, reply))
            f.notifications.update(listOf(mention, reply, post))
            checkNotice("mentions", "mention", "reply", "post")
            f.notifications.update(listOf(reply, post))
            checkNotice("replies", "reply", "post")
            f.notifications.update(listOf(post))
            checkNotice("channel_messages", "post")
        } finally {
            f.close()
            store.forgetAll()
        }
    }

    @Test @Config(sdk = [35])
    fun readingTheStackExcludesArrivalsAfterTheTapAndDuringTheRequest() = runTest {
        val store = PushBinding(org.robolectric.RuntimeEnvironment.getApplication())
        val binding = store.bind("https://zoo.test", "me")
        val channel = java.util.UUID.randomUUID().toString()
        store.syncConversations(binding, mapOf(channel to ConversationKind.Channel))
        val started = CompletableDeferred<String>()
        val finish = CompletableDeferred<Unit>()
        val engine = MockEngine(io.ktor.client.engine.mock.MockEngineConfig().apply {
            dispatcher = StandardTestDispatcher(testScheduler)
            addHandler { request ->
                started.complete(request.url.encodedPath + " " + (request.body as io.ktor.http.content.TextContent).text)
                finish.await()
                respond("{}")
            }
        })
        val f = Fixture(backgroundScope, engine = engine)
        try {
            val stack = listOf(row("mention", channel), row("post", channel, kind = "channel_message"))
            f.notifications.update(stack.take(1))
            f.notifications.update(stack)
            val action = f.rows().single().notification.actions.first().actionIntent
            val queued = stack + row("queued", channel)
            f.notifications.update(queued)
            val read = launch { f.notifications.receive(shadowOf(action).savedIntent) }
            assertEquals("""/api/notifications/read {"ids":["mention","post"]}""", started.await())
            f.notifications.update(queued + row("later", channel))
            finish.complete(Unit)
            read.join()
            assertEquals(listOf("queued", "later"), f.rows().single().notification.conversationMessages().map { it.noticeId })
        } finally {
            finish.complete(Unit)
            f.close()
            store.forgetAll()
        }
    }

    @Test @Config(sdk = [35])
    fun aLateAvatarStaysWithTheEarlierSenderAndDisappearsWhenTheChannelIsHidden() = runTest {
        val store = PushBinding(org.robolectric.RuntimeEnvironment.getApplication())
        val binding = store.bind("https://zoo.test", "me")
        val channel = java.util.UUID.randomUUID().toString()
        store.syncConversations(binding, mapOf(channel to ConversationKind.Channel))
        val f = Fixture(backgroundScope, StandardTestDispatcher(testScheduler))
        try {
            val first = row("first", channel, avatar = true)
            val second = obj("id" to "next", "channel_id" to channel, "actor_id" to "bob",
                "notification_type" to "channel_message", "message_id" to "message-next",
                "created_at" to "2026-11-16T00:00:01Z",
                "display_data" to obj("actor" to obj("display_name" to "Bob"), "message" to obj("content" to "Next")))
            f.notifications.update(listOf(first))
            f.notifications.update(listOf(first, second))
            runCurrent()
            f.image.complete(png())
            runCurrent()
            val stack = f.rows().single().notification
            val messages = stack.conversationMessages()
            assertEquals(listOf("first", "next"), messages.map { it.noticeId })
            assertNotNull(messages.first().senderPerson?.icon)
            assertNull(messages.last().senderPerson?.icon)
            assertNull(stack.getLargeIcon())
            assertTrue(stack.flags and Notification.FLAG_ONLY_ALERT_ONCE != 0)
            val change = backgroundScope.launch {
                f.app.repo.channels.write(f.app.api, "/channels/$channel", "PATCH",
                    row = obj("id" to channel, "is_nsfw" to true), beforeSend = { awaitCancellation() })
            }
            runCurrent()
            val hidden = f.rows().single().notification
            assertTrue(hidden.conversationMessages().none { it.senderPerson?.icon != null })
            assertNull(hidden.getLargeIcon())
            change.cancelAndJoin()
        } finally {
            f.close()
            store.forgetAll()
        }
    }

    @Test @Config(sdk = [35])
    fun anEvictedPostsAvatarCannotAlertAgain() = runTest {
        val store = PushBinding(org.robolectric.RuntimeEnvironment.getApplication())
        val binding = store.bind("https://zoo.test", "me")
        val channel = java.util.UUID.randomUUID().toString()
        store.syncConversations(binding, mapOf(channel to ConversationKind.Channel))
        val f = Fixture(backgroundScope, StandardTestDispatcher(testScheduler))
        try {
            val posts = (0..10).map { row("post-$it", channel, avatar = it == 0) }
            posts.indices.forEach { f.notifications.update(posts.take(it + 1)) }
            runCurrent()
            assertEquals(0, f.rows().single().notification.flags and Notification.FLAG_ONLY_ALERT_ONCE)
            f.image.complete(png())
            runCurrent()
            val stack = f.rows().single().notification
            assertTrue(stack.flags and Notification.FLAG_ONLY_ALERT_ONCE != 0)
            assertEquals(10, stack.conversationMessages().size)
        } finally {
            f.close()
            store.forgetAll()
        }
    }

    @Test @Config(sdk = [35])
    fun pushUsesRegistrationBoundReadActionsEvenAfterSessionDeath() = runTest {
        val store = PushBinding(org.robolectric.RuntimeEnvironment.getApplication())
        val binding = store.bind("https://zoo.test", "me")
        val channel = java.util.UUID.randomUUID().toString()
        store.syncConversations(binding, mapOf(channel to ConversationKind.Channel))
        val f = Fixture(backgroundScope)
        fun push(): Notification {
            showPushNotification(f.activity, mapOf(
                "userId" to "me", "binding" to binding, "notificationType" to "channel_message",
                "body" to "new", "tag" to "zoo-${java.util.UUID.randomUUID()}",
                "url" to "/channels/$channel?message=${java.util.UUID.randomUUID()}",
                "messageAt" to "1900000000000",
            ))
            return f.rows().single().notification
        }
        try {
            f.notifications.update(listOf(row("first", channel)))
            val original = f.rows().single()
            val live = push()
            assertEquals(2, live.conversationMessages().size)
            assertEquals("zoo-push-action", shadowOf(live.actions.single().actionIntent).savedIntent.data?.scheme)
            // Process death leaves the original notification in System UI without running close().
            f.notifications.close()
            f.manager.notify(original.tag, 0, original.notification)
            val cold = push()
            assertEquals(2, cold.conversationMessages().size)
            assertEquals("zoo-push-action", shadowOf(cold.actions.single().actionIntent).savedIntent.data?.scheme)
        } finally {
            f.close()
            store.forgetAll()
        }
    }

    @Test fun readCleanupLeavesTheIncomingCallRinging() = runTest {
        val f = Fixture(backgroundScope)
        try {
            val call = dmNotificationTag("me", "invite")
            val notice = Notification.Builder(f.activity, "zoo.mentions")
                .setSmallIcon(zoo.android.platform.notifications.R.drawable.ic_notification).build()
            f.manager.notify(call, INCOMING_NOTIFICATION, notice)
            f.manager.notify(notificationTag("me", "read"), 0, notice)

            f.notifications.update(emptyList())

            assertEquals(call to INCOMING_NOTIFICATION, f.rows().single().let { it.tag to it.id })
        } finally { f.close() }
    }

    @Test fun visibleSessionUsesADurableAccountBoundNotificationDestination() = runTest {
        val f = Fixture(backgroundScope)
        val store = PushBinding(f.activity)
        val binding = store.bind("https://zoo.test", "me")
        try {
            f.app.update(f.app.env.copy(visible = true))
            val id = java.util.UUID.randomUUID().toString()
            val channel = java.util.UUID.randomUUID().toString()
            val message = java.util.UUID.randomUUID().toString()
            f.notifications.update(listOf(obj(*(row(id, channel).map { it.key to it.value }.toTypedArray()),
                "message_id" to message)))
            val intent = shadowOf(f.rows().single().notification.contentIntent).savedIntent
            assertEquals(AndroidPushRegistration.OPEN_ACTION, intent.action)
            assertEquals(binding, intent.getStringExtra("binding"))
            assertEquals("/channels/$channel?message=$message", intent.getStringExtra("path"))
        } finally {
            store.clear(binding)
            f.close()
        }
    }

    @Test fun activityDisposalPreservesOnlyDurableNotificationTaps() = runTest {
        val f = Fixture(backgroundScope)
        val store = PushBinding(f.activity)
        val binding = store.bind("https://zoo.test", "me")
        try {
            val channel = java.util.UUID.randomUUID().toString()
            val rows = (1..2).map {
                obj(*(row(java.util.UUID.randomUUID().toString(), channel).map { it.key to it.value }.toTypedArray()),
                    "message_id" to java.util.UUID.randomUUID().toString())
            }
            f.notifications.update(rows)
            assertEquals(3, f.rows().size)
            assertTrue(f.rows().any { !it.notification.actions.isNullOrEmpty() })
            f.notifications.close(preserveNotifications = true)
            assertEquals(2, f.rows().size)
            for (notice in f.rows()) {
                assertTrue(notice.notification.actions.isNullOrEmpty(), "Expired session actions must not remain")
                assertNull(notice.notification.deleteIntent)
                val open = shadowOf(notice.notification.contentIntent).savedIntent
                assertEquals(AndroidPushRegistration.OPEN_ACTION, open.action)
                assertEquals(binding, open.getStringExtra("binding"))
            }
            clearNotifications(f.activity, "me")
            assertTrue(f.rows().isEmpty())
        } finally { store.clear(binding); f.close() }
    }

    @Test @Config(sdk = [26, 35])
    fun accessLossDuringResyncRemovesOnlyTheAffectedNotificationEvenWithAnAvatarOnTheWay() = runTest {
        val blocked = kotlinx.coroutines.flow.MutableStateFlow(emptySet<String>())
        val f = Fixture(backgroundScope, StandardTestDispatcher(testScheduler), blocked = blocked)
        fun children() = f.rows().filter { it.notification.flags and Notification.FLAG_GROUP_SUMMARY == 0 }
            .map { it.notification.extras.getCharSequence(Notification.EXTRA_TEXT).toString() }.toSet()
        try {
            runCurrent()
            f.notifications.update(listOf(row("first", "private", avatar = true), row("other", "general")))
            runCurrent()
            assertEquals(setOf("body-first", "body-other"), children())
            blocked.value = setOf("private")
            runCurrent()
            assertEquals(setOf("body-other"), children())
            f.image.complete(png())
            blocked.value = emptySet()
            runCurrent()
            assertEquals(setOf("body-other"), children())
        } finally { f.close() }
    }

    private fun pictureMessage() = obj("id" to "message-1", "display_data" to obj(
        "attachments" to kotlinx.serialization.json.JsonArray(listOf(obj("id" to "photo", "content_type" to "image/png")))))

    @Test @Config(sdk = [35])
    fun pictureAuthorizationAndDiskReadStartTogetherAndRevocationWinsInEitherOrder() = runTest {
        for (diskFirst in listOf(true, false)) {
            val disk = CompletableDeferred<ByteArray>()
            val deny = CompletableDeferred<Unit>()
            val events = mutableSetOf<String>()
            val engine = MockEngine(MockEngineConfig().apply {
                dispatcher = StandardTestDispatcher(testScheduler)
                addHandler { request ->
                    events += request.url.encodedPath
                    deny.await()
                    respond("{}", io.ktor.http.HttpStatusCode.Forbidden)
                }
            })
            val f = Fixture(backgroundScope, StandardTestDispatcher(testScheduler),
                channels = listOf(obj("id" to "general")), messages = listOf(pictureMessage()), engine = engine,
                preview = { key -> events += key; disk.await() })
            fun shown() = f.rows().single { it.notification.flags and Notification.FLAG_GROUP_SUMMARY == 0 }.notification
            try {
                f.notifications.update(listOf(row("1")))
                runCurrent()
                assertEquals(setOf("photo:original", "/api/attachments/photo/url"), events)
                assertFalse(shown().extras.containsKey(Notification.EXTRA_PICTURE))
                if (diskFirst) {
                    disk.complete(png())
                    runCurrent()
                    assertTrue(shown().extras.containsKey(Notification.EXTRA_PICTURE))
                }
                deny.complete(Unit)
                runCurrent()
                assertTrue(f.app.attachmentLinks.isDenied("photo"))
                if (!diskFirst) disk.complete(png())
                runCurrent()
                assertFalse(shown().extras.containsKey(Notification.EXTRA_PICTURE))
                assertEquals("body-1", shown().extras.getCharSequence(Notification.EXTRA_TEXT).toString())
            } finally { f.close() }
        }
    }

    @Test @Config(sdk = [35])
    fun anOfflineNotificationKeepsItsPictureOnFailureAndLosesItOnVerifiedDenial() = runTest {
        var attempts = 0
        val engine = MockEngine(MockEngineConfig().apply {
            dispatcher = StandardTestDispatcher(testScheduler)
            addHandler { request ->
                check(request.url.encodedPath == "/api/attachments/photo/url")
                respond("{}", if (++attempts == 1) io.ktor.http.HttpStatusCode.ServiceUnavailable
                    else io.ktor.http.HttpStatusCode.Forbidden)
            }
        })
        val f = Fixture(backgroundScope, StandardTestDispatcher(testScheduler),
            channels = listOf(obj("id" to "general")), messages = listOf(pictureMessage()),
            engine = engine, preview = { png() })
        fun visible() = f.rows().single { it.notification.flags and Notification.FLAG_GROUP_SUMMARY == 0 }
            .notification.extras.containsKey(Notification.EXTRA_PICTURE)
        fun connection(online: Boolean) {
            f.app.update(f.app.env.copy(online = online), reconnect = online)
            androidx.compose.runtime.snapshots.Snapshot.sendApplyNotifications()
            runCurrent()
        }
        try {
            connection(false)
            f.notifications.update(listOf(row("1")))
            runCurrent()
            assertTrue(visible())
            assertEquals(0, attempts)
            connection(true)
            assertEquals(1, attempts)
            assertTrue(visible())
            connection(true)
            assertEquals(2, attempts)
            assertFalse(visible())
        } finally { f.close() }
    }

    @Test fun activityDisposalRemovesAttachmentPictureAndPreservesNotificationBodyAndTap() = runTest {
        val f = Fixture(backgroundScope)
        val store = PushBinding(f.activity)
        val binding = store.bind("https://zoo.test", "me")
        try {
            val id = java.util.UUID.randomUUID().toString()
            val channel = java.util.UUID.randomUUID().toString()
            val message = java.util.UUID.randomUUID().toString()
            val noticeRow = row(id, channel).toMutableMap().apply {
                put("message_id", kotlinx.serialization.json.JsonPrimitive(message))
            }
            f.notifications.update(listOf(kotlinx.serialization.json.JsonObject(noticeRow)))
            val notice = f.rows().single()
            val withPicture = Notification.Builder.recoverBuilder(f.activity, notice.notification)
                .setContentText("saved body")
                .setStyle(Notification.BigPictureStyle().bigPicture(Bitmap.createBitmap(8, 8, Bitmap.Config.ARGB_8888)))
                .build()
            f.manager.notify(notice.tag, notice.id, withPicture)
            assertTrue(f.rows().single().notification.extras.containsKey(Notification.EXTRA_PICTURE))

            f.notifications.close(preserveNotifications = true)

            val detached = f.rows().single().notification
            assertFalse(detached.extras.containsKey(Notification.EXTRA_PICTURE))
            assertEquals("saved body", detached.extras.getCharSequence(Notification.EXTRA_TEXT).toString())
            val open = shadowOf(detached.contentIntent).savedIntent
            assertEquals("/channels/$channel?message=$message", open.getStringExtra("path"))
            assertEquals(binding, open.getStringExtra("binding"))
        } finally { store.clear(binding); f.close() }
    }

    @Test fun tappedDurableNotificationCannotReturnWhenItsAvatarFinishes() = runTest {
        val f = Fixture(backgroundScope)
        val push = f.registerPush()
        try {
            val channel = java.util.UUID.randomUUID().toString()
            val rows = (1..2).map {
                obj(*(row(java.util.UUID.randomUUID().toString(), channel, avatar = true).map { it.key to it.value }.toTypedArray()),
                    "message_id" to java.util.UUID.randomUUID().toString())
            }
            f.notifications.update(rows)
            runCurrent()
            val child = f.rows().first { it.notification.flags and Notification.FLAG_GROUP_SUMMARY == 0 }
            assertTrue(push.open(shadowOf(child.notification.contentIntent).savedIntent, f.notifications::dismissTag))
            assertEquals(1, f.summary().notification.number)
            f.image.complete(png())
            runCurrent()
            assertTrue(f.rows().none { it.tag == child.tag }, "Avatar completion cannot repost the tapped notification")
        } finally { push.forget(); f.close() }
    }

    @Test fun dmMentionsUseTheActorForBothConversationAndSummary() = runTest {
        val f = Fixture(backgroundScope)
        try {
            f.notifications.update(listOf(row("1", "DM:me:alice"), row("2", "DM:me:alice")))
            assertEquals("Alice", f.summary().notification.extras.getCharSequence(Notification.EXTRA_TITLE))
            val child = f.rows().first { it.notification.flags and Notification.FLAG_GROUP_SUMMARY == 0 }.notification
            assertEquals("Alice", child.extras.getCharSequence(Notification.EXTRA_TITLE).toString())
            assertNull(child.extras.getCharSequence(Notification.EXTRA_CONVERSATION_TITLE))
        } finally { f.close() }
    }

    private suspend fun TestScope.cachedReactionIcon(width: Int, height: Int): Bitmap {
        val f = Fixture(backgroundScope)
        try {
            val base = f.app.config.apiBaseUrl
            val imageId = "a".repeat(64)
            val key = "apub:$imageId::party:"
            f.image.complete(png(width, height))
            f.app.imageBitmap("$base/api/activitypub/emoji-images/$imageId")
            val tag = notificationTag("me", "wide")
            f.manager.notify(tag, 0, Notification.Builder(f.activity, "zoo.reactions")
                .setSmallIcon(zoo.android.platform.notifications.R.drawable.ic_notification)
                .setContentTitle(":party:  Alice")
                .addExtras(Bundle().apply { putString(REACTION_LABEL, key) }).build())

            applyCachedReaction(f.activity, base, "me", tag, key, f.app)

            return assertNotNull(f.rows().single().notification.displayedImage())
        } finally { f.close() }
    }

    @Test fun wideCustomReactionKeepsItsAspectRatioFromTheSessionCache() = runTest {
        val bitmap = cachedReactionIcon(512, 192)
        assertEquals(128 to 128, bitmap.width to bitmap.height)
        assertEquals(Color.TRANSPARENT, bitmap.getPixel(64, 39))
        assertEquals(Color.GREEN, bitmap.getPixel(0, 40))
        assertEquals(Color.GREEN, bitmap.getPixel(127, 87))
        assertEquals(Color.TRANSPARENT, bitmap.getPixel(64, 88))
    }

    @Test fun thinCustomReactionsKeepOneVisiblePixelAcrossTheShortEdge() = runTest {
        val tall = cachedReactionIcon(8, 2048)
        val wide = cachedReactionIcon(2048, 8)
        assertEquals(1, (63..64).count { tall.getPixel(it, 64) == Color.GREEN })
        assertEquals(1, (63..64).count { wide.getPixel(64, it) == Color.GREEN })
    }

    @Test fun sensitiveChannelHidesMediaEvenWhenTheNotificationOmitsTheFlag() = runTest {
        val f = Fixture(backgroundScope, channels = listOf(obj("id" to "general", "is_nsfw" to true)))
        fun reaction(id: String, key: String) = obj(
            "id" to id, "channel_id" to "general", "notification_type" to "reaction", "reaction" to key,
            "display_data" to obj("actor" to obj("display_name" to "Alice"), "message" to obj("content" to "Post")),
        )
        try {
            f.notifications.update(listOf(row("mention", avatar = true), reaction("one", ":party:"), reaction("two", "🎉")))
            runCurrent()

            assertTrue(f.requested.isEmpty())
            for (id in listOf("one", "two")) {
                val notice = f.rows().single { it.tag == notificationTag("me", id) }.notification
                assertNull(notice.displayedImage())
                assertEquals("Alice", notice.extras.getCharSequence(Notification.EXTRA_TITLE).toString())
                assertEquals("", notice.extras.getString(REACTION_LABEL))
            }
            assertEquals(listOf("Alice: Post", "Alice: Post"),
                f.summary().notification.extras.getCharSequenceArray(Notification.EXTRA_TEXT_LINES)?.map { it.toString() })
        } finally { f.close() }
    }

    @Implements(NotificationManager::class)
    class DismissDuringSnapshot : ShadowNotificationManager() {
        @Implementation
        override fun getActiveNotifications() = super.getActiveNotifications().also {
            cancel(notificationTag("me", "dismissed"), 0)
        }
    }

    @Config(shadows = [DismissDuringSnapshot::class])
    @Test fun hidingRetainedMediaKeepsDeleteIntentAndDoesNotRestoreDismissedNotifications() = runTest {
        val f = Fixture(backgroundScope, channels = listOf(obj("id" to "general", "is_nsfw" to true)),
            initialNotifications = null)
        try {
            val delete = PendingIntent.getBroadcast(f.activity, 0, Intent("dismiss"), PendingIntent.FLAG_IMMUTABLE)
            val notification = Notification.Builder(f.activity, "zoo.mentions")
                .setSmallIcon(zoo.android.platform.notifications.R.drawable.ic_notification)
                .setDeleteIntent(delete).build()
            for (id in listOf("kept", "dismissed")) f.manager.notify(notificationTag("me", id), 0, notification)

            f.notifications.update(listOf(row("kept"), row("dismissed")))

            val kept = f.rows().single()
            assertEquals(notificationTag("me", "kept"), kept.tag)
            assertEquals(delete, kept.notification.deleteIntent)
        } finally { f.close() }
    }

    @Implements(NotificationManager::class)
    class DelayedSnapshot : ShadowNotificationManager() {
        var snapshot: Array<android.service.notification.StatusBarNotification>? = null
        @Implementation
        override fun getActiveNotifications() = snapshot ?: super.getActiveNotifications()
    }

    @Config(shadows = [DelayedSnapshot::class])
    @Test fun sensitiveSummaryUsesRedactedReactionBeforeTheSystemPublishesIt() = runTest {
        fun uuid() = java.util.UUID.randomUUID().toString()
        val channel = uuid()
        val f = Fixture(backgroundScope, channels = listOf(obj("id" to channel, "is_nsfw" to true)),
            initialNotifications = null)
        val binding = PushBinding(f.activity).bind("https://zoo.test", "me")
        try {
            val rows = List(2) {
                val id = uuid()
                showPushNotification(f.activity, mapOf("binding" to binding, "userId" to "me",
                    "tag" to "zoo-$id", "notificationType" to "reaction", "actor" to "Alice",
                    "reaction" to "👏", "body" to "post", "url" to "/channels/$channel?message=${uuid()}"))
                obj("id" to id, "channel_id" to channel, "notification_type" to "reaction",
                    "display_data" to obj("actor" to obj("display_name" to "Alice")))
            }
            fun lines() = f.summary().notification.extras.getCharSequenceArray(Notification.EXTRA_TEXT_LINES)!!
                .map { it.toString() }
            assertTrue(lines().any { "👏" in it })
            val system = shadowOf(f.manager) as DelayedSnapshot
            system.snapshot = f.manager.activeNotifications
            f.notifications.update(rows)
            system.snapshot = null
            assertEquals(listOf("Alice: post", "Alice: post"), lines())
        } finally { f.close() }
    }

    @Test fun hidingRetainedMediaPreservesBothLinesWhenTheSummaryIsRebuilt() = runTest {
        fun uuid() = java.util.UUID.randomUUID().toString()
        val channel = uuid()
        val f = Fixture(backgroundScope, channels = listOf(obj("id" to channel, "is_nsfw" to true)),
            initialNotifications = null)
        val binding = PushBinding(f.activity).bind("https://zoo.test", "me")
        try {
            val rows = listOf("first", "second").map { text ->
                val id = uuid()
                showPushNotification(f.activity, mapOf("binding" to binding, "userId" to "me",
                    "tag" to "zoo-$id", "notificationType" to "mention", "actor" to "Alice",
                    "channelName" to "general", "body" to text, "url" to "/channels/$channel?message=${uuid()}"))
                row(id, channel)
            }
            f.notifications.update(rows)
            val children = f.rows().filter { it.notification.flags and Notification.FLAG_GROUP_SUMMARY == 0 }
            assertTrue(children.all { it.notification.extras.getString(PUSH_KIND) == "mention" })
            assertTrue(children.all { !it.notification.extras.containsKey(Notification.EXTRA_MESSAGES) })
            val summary = f.summary().notification
            assertEquals("#general", summary.extras.getCharSequence(Notification.EXTRA_TITLE))
            assertEquals(setOf("Alice: first", "Alice: second"),
                summary.extras.getCharSequenceArray(Notification.EXTRA_TEXT_LINES)?.map { it.toString() }?.toSet())
        } finally { f.close() }
    }

    @Test fun recreatedActivityHidesRetainedMediaWhetherChannelSettingsArriveBeforeOrAfterSync() = runTest {
        fun uuid() = java.util.UUID.randomUUID().toString()
        val earlyChannel = uuid()
        val lateChannel = uuid()
        val early = obj("id" to uuid(), "channel_id" to earlyChannel, "message_id" to uuid(),
            "notification_type" to "mention", "display_data" to obj(
                "actor" to obj("display_name" to "Alice", "avatar_url" to "https://media.test/alice.png"),
                "message" to obj("content" to "Post")))
        fun reaction() = obj("id" to uuid(), "channel_id" to lateChannel, "message_id" to uuid(),
            "notification_type" to "reaction", "reaction" to "🎉")
        val late = reaction()
        val dismissed = reaction()
        val rows = listOf(early, late, dismissed)
        val original = Fixture(backgroundScope, StandardTestDispatcher(testScheduler))
        val store = PushBinding(original.activity)
        val binding = store.bind("https://zoo.test", "me")
        fun tag(row: Row) = notificationTag("me", row.text("id"))
        try {
            original.image.complete(png())
            original.notifications.update(rows)
            runCurrent()
            original.notifications.close(preserveNotifications = true)
            original.activity.finish()
            original.manager.cancel(tag(dismissed), 0)
            assertEquals(2, original.rows().count { it.notification.displayedImage() != null })

            val next = Fixture(backgroundScope, channels = listOf(obj("id" to earlyChannel, "is_nsfw" to true)),
                initialNotifications = rows)
            try {
                fun notice(row: Row) = next.rows().single { it.tag == tag(row) }.notification
                assertNull(notice(early).getLargeIcon())
                assertFalse(notice(early).extras.containsKey(Notification.EXTRA_MESSAGES))
                assertEquals("Post", notice(early).extras.getCharSequence(Notification.EXTRA_TEXT).toString())
                assertNotNull(notice(late).displayedImage())
                val change = backgroundScope.launch {
                    next.app.repo.channels.write(next.app.api, "/channels/$lateChannel", "PATCH",
                        row = obj("id" to lateChannel, "is_nsfw" to true), beforeSend = { awaitCancellation() })
                }
                runCurrent()
                assertEquals(setOf(tag(early), tag(late)), next.rows().map { it.tag }.toSet())
                assertNull(notice(late).displayedImage())
                assertEquals("", notice(late).extras.getString(REACTION_LABEL))
                assertEquals(binding, shadowOf(notice(late).contentIntent).savedIntent.getStringExtra("binding"))
                change.cancelAndJoin()
            } finally { next.close() }
        } finally { store.clear(binding); original.close() }
    }

    @Test fun enablingSensitiveModeRemovesAnAlreadyVisibleReaction() = runTest {
        val f = Fixture(backgroundScope)
        try {
            f.notifications.update(listOf(obj("id" to "one", "channel_id" to "general",
                "notification_type" to "reaction", "reaction" to "🎉")))
            assertNotNull(f.rows().single().notification.displayedImage())

            val change = backgroundScope.launch {
                f.app.repo.channels.write(f.app.api, "/channels/general", "PATCH",
                    row = obj("id" to "general", "is_nsfw" to true), beforeSend = { awaitCancellation() })
            }
            runCurrent()
            assertNull(f.rows().single().notification.displayedImage())
            change.cancelAndJoin()
        } finally { f.close() }
    }

    @Test fun separateReactionsKeepTheirEmojiWhetherPushOrSyncArrivesFirst() = runTest {
        val f = Fixture(backgroundScope)
        val store = PushBinding(f.activity)
        val binding = store.bind("https://zoo.test", "me")
        fun uuid() = java.util.UUID.randomUUID().toString()
        val channel = uuid()
        val message = uuid()
        val first = uuid()
        val second = uuid()
        fun reaction(id: String, emoji: String, sensitive: Boolean = false) = obj(
            "id" to id, "channel_id" to channel, "message_id" to message,
            "actor_id" to "alice", "notification_type" to "reaction",
            "created_at" to "2026-11-16T00:00:00Z",
            "display_data" to obj("actor" to obj("display_name" to "Alice"),
                "channel" to obj("channel_name" to "general", "is_nsfw" to sensitive), "message" to obj("content" to "Post"),
                "reactions" to kotlinx.serialization.json.JsonArray(listOf(obj("user_id" to "alice", "emoji" to emoji)))),
        )
        fun push(id: String, emoji: String) = showPushNotification(f.activity, mapOf(
            "binding" to binding, "userId" to "me", "tag" to "zoo-$id", "url" to "/channels/$channel?message=$message",
            "actor" to "Alice", "channelName" to "general", "notificationType" to "reaction",
            "body" to "Post", "reaction" to emoji,
        ))
        fun child(id: String) = f.rows().single { it.tag == notificationTag("me", id) }.notification
        try {
            // The synchronized projection only knows the latest emoji on this post.
            push(second, "🎉")
            f.notifications.update(listOf(reaction(first, "🎉"), reaction(second, "🎉")))
            push(first, "👏")
            assertEquals("Alice · #general", child(first).extras.getCharSequence(Notification.EXTRA_TITLE).toString())
            assertEquals("👏", child(first).extras.getString(REACTION_LABEL))
            assertNotNull(child(first).displayedImage())
            assertEquals(1, child(first).actions.size)
            f.notifications.update(listOf(reaction(first, "🙂"), reaction(second, "🙂")))
            assertEquals("Alice · #general", child(first).extras.getCharSequence(Notification.EXTRA_TITLE).toString())
            assertEquals("👏", child(first).extras.getString(REACTION_LABEL))
            assertNotNull(child(first).displayedImage())
            assertEquals("Alice · #general", child(second).extras.getCharSequence(Notification.EXTRA_TITLE).toString())
            assertEquals("🎉", child(second).extras.getString(REACTION_LABEL))
            assertNotNull(child(second).displayedImage())
            assertEquals(setOf("👏  Alice: Post", "🎉  Alice: Post"),
                f.summary().notification.extras.getCharSequenceArray(Notification.EXTRA_TEXT_LINES)?.map { it.toString() }?.toSet())
            val hidden = uuid()
            f.notifications.update(listOf(reaction(hidden, "🙂", sensitive = true)))
            push(hidden, "👏")
            assertNull(child(hidden).displayedImage())
            assertEquals("Alice · #general", child(hidden).extras.getCharSequence(Notification.EXTRA_TITLE).toString())

            f.notifications.update(listOf(reaction(hidden, "🙂")))
            assertEquals("🙂", child(hidden).extras.getString(REACTION_LABEL))
            assertNotNull(child(hidden).displayedImage())
        } finally { store.clear(binding); f.close() }
    }

    @Test fun summariesRemainUntilTheLastChildIsRead() = runTest {
        val f = Fixture(backgroundScope)
        try {
            val first = row("1")
            val second = row("2")
            f.notifications.update(listOf(first))
            assertEquals(1, f.rows().size)
            f.notifications.update(listOf(second, first))
            assertEquals(3, f.rows().size)
            val summary = f.summary().notification
            assertEquals(2, summary.number)
            assertEquals("#general", summary.extras.getCharSequence(Notification.EXTRA_TITLE).toString())
            assertEquals(zoo.android.platform.notifications.R.drawable.ic_notification, summary.smallIcon.resId)
            assertEquals("Zoo", summary.publicVersion.extras.getCharSequence(Notification.EXTRA_TITLE).toString())
            assertNull(summary.publicVersion.extras.getCharSequenceArray(Notification.EXTRA_TEXT_LINES))
            assertTrue(f.rows().all { it.notification.group == summary.group })
            assertEquals("2", shadowOf(summary.contentIntent).savedIntent.getStringExtra("notification"))
            assertEquals(Notification.VISIBILITY_PRIVATE, summary.visibility)
            assertEquals(Notification.GROUP_ALERT_CHILDREN, summary.groupAlertBehavior)
            assertEquals(listOf("Alice: body-1", "Alice: body-2"),
                summary.extras.getCharSequenceArray(Notification.EXTRA_TEXT_LINES)?.map { it.toString() })
            f.notifications.update(listOf(first))
            assertEquals(1, f.summary().notification.number)
            f.notifications.update(emptyList())
            assertTrue(f.rows().isEmpty())
            f.notifications.update(listOf(first, second))
            assertTrue(f.rows().isEmpty(), "Old IDs must not be reposted")
        } finally { f.close() }
    }

    @Test fun dismissingAGroupDoesNotDismissAnotherChannelOrMarkMessagesRead() = runTest {
        val f = Fixture(backgroundScope)
        try {
            f.notifications.update(listOf(row("1"), row("2"), row("3", "other")))
            val dismiss = shadowOf(f.summary().notification.deleteIntent).savedIntent
            f.notifications.receive(Intent(dismiss).putExtra("session", "stale-session"))
            assertEquals(4, f.rows().size)
            f.notifications.receive(dismiss)
            assertEquals(1, f.rows().size)
            assertTrue(f.rows().single().tag.endsWith(":3"))
            assertEquals(0, f.apiCalls)
            f.notifications.close()
            assertTrue(f.rows().isEmpty())
        } finally { f.close() }
    }

    @Test fun sharedSlowAvatarsDoNotDelayNotificationsOrReviveThemAfterLogout() = runTest {
        val f = Fixture(backgroundScope)
        try {
            f.notifications.update(listOf(row("1", avatar = true), row("2", avatar = true)))
            assertEquals(3, f.rows().size, "Post text before waiting for an image")
            runCurrent()
            assertEquals(listOf("https://media.test/alice.png"), f.requested)
            f.notifications.close()
            f.image.complete(byteArrayOf())
            runCurrent()
            assertTrue(f.rows().isEmpty())
            f.notifications.update(listOf(row("3")))
            assertTrue(f.rows().isEmpty(), "A closed session cannot post notifications")
        } finally { f.close() }
    }

    private fun png(width: Int = 512, height: Int = 512): ByteArray = ByteArrayOutputStream().use { output ->
        val bitmap = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
        try {
            bitmap.eraseColor(Color.GREEN)
            assertTrue(bitmap.compress(Bitmap.CompressFormat.PNG, 100, output))
            output.toByteArray()
        } finally { bitmap.recycle() }
    }

    private fun message(notification: Notification): Bundle =
        notification.extras.getParcelableArray(Notification.EXTRA_MESSAGES)!!.single() as Bundle

    @Test @Config(sdk = [35])
    fun directMessageIconsKeepTheirResolutionWithoutEnlargingTheSenderInEveryMessage() {
        for (edge in listOf(256, 512)) {
            val avatar = decodeNotificationAvatar(png(edge, edge))
            assertEquals(108, avatar.shortcut.width)
            assertEquals(108, avatar.shortcut.height)
            assertEquals(96, avatar.sender.width)
            assertEquals(96, avatar.sender.height)
        }
        val small = decodeNotificationAvatar(png(48, 24))
        assertEquals(48, small.sender.width)
        assertTrue(small.shortcut === small.sender)
    }

    @Test fun successfulAvatarUpdatesTheIconAndPreservesTheMessage() = runTest {
        val f = Fixture(backgroundScope, StandardTestDispatcher(testScheduler))
        try {
            f.notifications.update(listOf(row("1", avatar = true)))
            assertNull(f.rows().single().notification.getLargeIcon())
            runCurrent()
            f.image.complete(png())
            runCurrent()
            val notification = f.rows().single().notification
            assertNotNull(notification.getLargeIcon())
            assertEquals("body-1", message(notification).getCharSequence("text").toString())
            if (Build.VERSION.SDK_INT >= 28) {
                val sender = assertNotNull(message(notification).getParcelable<android.app.Person>("sender_person"))
                assertNotNull(sender.icon)
            }
            assertEquals(1, f.requested.size)
        } finally { f.close() }
    }

    @Test fun failedAvatarsKeepTheTextAndRetryOnTheNextNotification() = runTest {
        val f = Fixture(backgroundScope, StandardTestDispatcher(testScheduler))
        try {
            f.notifications.update(listOf(row("1", avatar = true)))
            runCurrent()
            f.image.completeExceptionally(IllegalStateException("Temporary failure"))
            runCurrent()
            assertNull(f.rows().single().notification.getLargeIcon())
            assertEquals("body-1", message(f.rows().single().notification).getCharSequence("text").toString())
            f.image = CompletableDeferred(png())
            f.notifications.update(listOf(row("1", avatar = true), row("2", avatar = true)))
            runCurrent()
            assertEquals(2, f.requested.size)
            f.rows().filter { it.notification.flags and Notification.FLAG_GROUP_SUMMARY == 0 }
                .forEach { assertNotNull(it.notification.getLargeIcon()) }
        } finally { f.close() }
    }

    @Test fun timedOutAvatarsKeepTheTextAndCanUseTheSharedDownloadLater() = runTest {
        val f = Fixture(backgroundScope, StandardTestDispatcher(testScheduler))
        try {
            f.notifications.update(listOf(row("1", avatar = true)))
            runCurrent()
            advanceTimeBy(8_001)
            runCurrent()
            assertNull(f.rows().single().notification.getLargeIcon())
            assertEquals("body-1", message(f.rows().single().notification).getCharSequence("text").toString())
            f.image.complete(png())
            runCurrent()
            f.notifications.update(listOf(row("1", avatar = true), row("2", avatar = true)))
            runCurrent()
            assertEquals(1, f.requested.size, "Reuse the session's completed download")
            f.rows().filter { it.notification.flags and Notification.FLAG_GROUP_SUMMARY == 0 }
                .forEach { assertNotNull(it.notification.getLargeIcon()) }
        } finally { f.close() }
    }

    @Test fun slowDownloadsDoNotOccupyTheTwoDecodeSlots() = runTest {
        val f = Fixture(backgroundScope, StandardTestDispatcher(testScheduler))
        try {
            val rows = (1..6).map { id ->
                val original = row(id.toString(), avatar = true)
                obj(*original.map { it.key to it.value }.toTypedArray(),
                    "display_data" to obj("actor" to obj("display_name" to "User $id",
                        "avatar_url" to "https://media.test/$id.png"),
                        "message" to obj("content" to "body-$id")))
            }
            f.notifications.update(rows)
            runCurrent()
            assertEquals(6, f.requested.size, "Start downloads without waiting for a decode permit")
            advanceTimeBy(3_000)
            f.image.complete(png())
            runCurrent()
            f.rows().filter { it.notification.flags and Notification.FLAG_GROUP_SUMMARY == 0 }
                .forEach { assertNotNull(it.notification.getLargeIcon()) }
        } finally { f.close() }
    }

    @Test fun aBatchBuildsItsOverviewOnceAndGroupDismissalDoesNotRepostIt() = runTest {
        val f = Fixture(backgroundScope)
        try {
            val rows = (1..6).map { id ->
                val original = row(id.toString())
                obj(*original.map { it.key to it.value }.toTypedArray(),
                    "display_data" to obj("actor" to obj("display_name" to "Alice"),
                        "message" to obj("content" to "")))
            }
            f.notifications.update(rows)
            assertEquals(6, f.translated.count { it == "notifications.mention" },
                "Reuse the six formatted children for the overview")
            val before = f.translated.size
            f.notifications.receive(shadowOf(f.summary().notification.deleteIntent).savedIntent)
            assertTrue(f.rows().isEmpty())
            assertEquals(before, f.translated.size, "Do not rebuild an overview while dismissing the group")
        } finally { f.close() }
    }

    @Test fun groupOverviewIsBoundedAndIndividualActionsRemainAvailable() = runTest {
        val f = Fixture(backgroundScope)
        try {
            f.notifications.update((1..7).map { row(it.toString()) })
            assertEquals(8, f.rows().size)
            assertEquals(7, f.summary().notification.number)
            assertEquals(5, f.summary().notification.extras
                .getCharSequenceArray(Notification.EXTRA_TEXT_LINES)?.size)
            f.rows().filter { it.notification.flags and Notification.FLAG_GROUP_SUMMARY == 0 }
                .forEach { assertEquals(1, it.notification.actions.size) }
        } finally { f.close() }
    }

    @Test fun synchronizedEditsDoNotEraseAnActionError() = runTest {
        val f = Fixture(backgroundScope)
        try {
            val original = row("1")
            f.notifications.update(listOf(original))
            val read = shadowOf(f.rows().single().notification.actions.single().actionIntent).savedIntent
            f.notifications.receive(read)
            assertEquals(1, f.apiCalls)
            assertEquals("notifications.readError", f.rows().single().notification.extras
                .getCharSequence(Notification.EXTRA_TEXT).toString())
            f.notifications.update(listOf(obj(*original.map { it.key to it.value }.toTypedArray(),
                "display_data" to obj("actor" to obj("display_name" to "Alice Updated"),
                    "message" to obj("content" to "edited")))))
            assertEquals("notifications.readError", f.rows().single().notification.extras
                .getCharSequence(Notification.EXTRA_TEXT).toString())
        } finally { f.close() }
    }
}
