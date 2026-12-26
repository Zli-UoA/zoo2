package zoo.android

import kotlin.test.*
import kotlinx.coroutines.*
import zoo.JoinedThreads
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.annotation.SQLiteMode
import zoo.ChannelReadPosition
import zoo.JoinedThread
import zoo.channelReadPositionsCacheKey
import zoo.encodeChannelReadPositions
import zoo.encodeJoinedThreads
import zoo.joinedThreadsCacheKey
import zoo.shapeCacheKey

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], manifest = Config.NONE)
@SQLiteMode(SQLiteMode.Mode.NATIVE)
class DisplayDatabaseTest {
    private val context get() = RuntimeEnvironment.getApplication()
    private val user = ShareAccount("https://display.test", "me")
    private val config = zoo.Config(user.server, "/api/shapes", user.userId, false)
    private val rooms = shapeCacheKey(config, "channels")
    private val messages = shapeCacheKey(config, "messages", mapOf("channel_id" to "c"), onDemand = true)
    private val raw = """{"rows":[{"channel_id":"c","id":"m","content":"body"}]}"""
    private val legacy get() = AccountCache(accountCacheDirectory(context, user.server, user.userId))

    @Test fun batchCommitsTogetherAndReverseLookupFollowsRollbackAndRevocation() {
        val db = DisplayDatabase.open(context, user)
        fun window(id: String) = DisplayWindow.messages(id, "c", raw, false, false, id, "m")
        db.transaction {
            put(window("main"))
            put(window("replies"))
        }
        assertFailsWith<IllegalStateException> {
            db.transaction {
                delete("main")
                put(window("history"))
                error("interrupted")
            }
        }
        assertEquals(setOf("main", "replies"), db.transaction { referringTo("m") })
        db.transaction { invalidate("c") }
        assertTrue(db.transaction { referringTo("m") }!!.isEmpty())
        assertEquals("0", db.transaction { meta("bytes") })
    }

    @Test fun evictionRespectsRecentReadsViewerAndStartupAndRollsBackIfNoVictimFits() {
        assertEquals(64L * 1024 * 1024, DISPLAY_BUDGET)
        fun window(id: String, visible: Boolean = false) = DisplayWindow.messages(id, "c", raw, false, visible)
        val size = window("a").json.length
        val db = DisplayDatabase.open(context, user, budget = 3L * size + 2)
        db.transaction {
            put(DisplayWindow.projection("summary", "", "{}"))
            put(window("view", true))
            put(window("a"))
            put(window("b"))
            read("a")
            put(window("next"))
        }
        assertNull(db.transaction { read("b") })
        for (key in listOf("summary", "view", "a", "next")) assertNotNull(db.transaction { read(key) })
        assertNull(db.transaction { put(DisplayWindow.projection("large", "", "x".repeat(size * 3))) })
        assertNotNull(db.transaction { read("a") })
    }

    @Test fun expirationIsolatesOldHandlesAndLogoutRemovesDatabaseAndLegacyFiles() {
        val folders = AccountFolders(context, user)
        val first = DisplayCache(context, user)
        first.write(rooms, """[{"id":"c"}]""")
        assertTrue(first.db.file.startsWith(context.noBackupFilesDir))
        assertNull(DisplayDatabase.open(context, user, workspace = "other").transaction { read(rooms) })
        assertNull(DisplayDatabase.open(context, user.copy(server = "https://elsewhere.test")).transaction { read(rooms) })
        folders.expire()
        val next = AccountFolders(context, user)
        val current = DisplayCache(context, user)
        first.write(rooms, "[]")
        assertNull(first.read(rooms))
        assertEquals("""[{"id":"c"}]""", current.read(rooms))
        legacy.write("other", "legacy")
        next.logout()
        current.write(rooms, "[]")
        assertFalse(first.db.file.exists())
        assertNull(legacy.read("other"))
        assertNull(DisplayCache(context, user).read(rooms))
    }

    @Test fun explicitLogoutWinsEvenIfExpiryClosesTheOwnerFirst() {
        val folders = AccountFolders(context, user)
        val cache = DisplayCache(context, user)
        cache.write(rooms, """[{"id":"c"}]""")
        legacy.write("old", "previous")
        folders.beginLogout()
        folders.expire()
        folders.logout()
        assertFalse(cache.db.file.exists())
        assertNull(legacy.read("old"))
        assertNull(DisplayCache(context, user).read(rooms))
    }

    @Test fun interruptedLogoutRetriesBeforeOpeningOrImportingAnyLegacyValue() {
        val cache = DisplayCache(context, user)
        cache.write(rooms, """[{"id":"c"}]""")
        cache.db.close(erase = false)
        val marker = java.io.File("${cache.db.file}.purge")
        marker.createNewFile()
        legacy.write(rooms, """[{"id":"stale"}]""")
        assertNull(DisplayCache(context, user).read(rooms))
        assertFalse(marker.exists())
        assertNull(legacy.read(rooms))
    }

    @Test fun revokedChannelCannotReturnViaLegacyQuoteNotificationOrDelayedWriterAfterRejoin() {
        val cache = DisplayCache(context, user)
        val notices = shapeCacheKey(config, "notifications")
        val home = zoo.homeTimelineCacheKey("home")
        cache.write(rooms, """[{"id":"c"},{"id":"other"}]""")
        cache.write(messages, raw)
        cache.write(notices, """[{"id":"n","channel_id":"c"}]""")
        cache.write(home, """{"timeline":"home","posts":[{"quote":{"post":{"channel_id":"c"}}}]}""")
        cache.revoke(setOf("c"))
        legacy.write(messages, raw)
        // The channels writer finishes before membership has confirmed re-entry.
        cache.write(rooms, """[{"id":"other"},{"id":"c"}]""")
        assertEquals("""[{"id":"other"}]""", cache.read(rooms))
        cache.allow(setOf("c"), listOf(zoo.obj("id" to "other"), zoo.obj("id" to "c")),
            listOf(zoo.obj("channel_id" to "c", "user_id" to "me")))
        cache.write(messages, raw, expected = 0)
        for (key in listOf(messages, notices, home)) assertNull(cache.read(key))
        val restored = AndroidChannelCache(context, user).channels()
        assertEquals(2, restored.channels.size)
        assertEquals(1, restored.memberships.size)
    }

    @Test fun savingMembershipAlonePreservesPublicWindowsButRevokesPrivateOnesBeforeRestart() {
        val members = shapeCacheKey(config, "channel_users")
        val home = zoo.homeTimelineCacheKey("home")
        val public = """[{"id":"c","channel_name":"general","is_dm":false,"encrypted":false,"is_private":false}]"""
        val membership = """[{"channel_id":"c","user_id":"me"}]"""
        val cache = DisplayCache(context, user)
        cache.write(rooms, public)
        cache.write(members, membership)
        cache.write(messages, raw)
        cache.write(home, """{"timeline":"home","posts":[{"channel_id":"c"}]}""")
        cache.write(members, "[]")
        assertEquals(public, cache.read(rooms))
        assertEquals(raw, cache.read(messages))
        assertNotNull(cache.read(home))
        cache.write(members, membership)
        cache.write(rooms, public.replace("private\":false", "private\":true"))
        cache.write(members, "[]")
        cache.db.close(erase = false)
        val next = DisplayCache(context, user)
        assertNull(next.read(messages))
        assertNull(next.read(home))
        assertEquals("[]", next.read(rooms))
    }

    @Test fun sidebarProjectionSurvivesRestartAndDropsOnlyTheDepartedChannel() {
        val cache = DisplayCache(context, user)
        try {
            assertNull(AndroidChannelCache(context, user).channels().joinedThreads)
            val members = shapeCacheKey(config, "channel_users")
            val positions = channelReadPositionsCacheKey(config)
            cache.write(rooms, """[
                {"id":"c","channel_name":"general","is_private":false,"is_dm":false,"encrypted":false},
                {"id":"e","channel_name":"encrypted","is_private":true,"is_dm":false,"encrypted":true}
            ]""")
            cache.write(members, """[{"channel_id":"c","user_id":"me"},{"channel_id":"e","user_id":"me"}]""")
            cache.write(messages, raw)
            cache.write(positions, encodeChannelReadPositions(mapOf(
                "c" to ChannelReadPosition(1L, true),
                "e" to ChannelReadPosition(2L, false),
            )))
            // Even raw input at the database boundary cannot persist a server excerpt.
            cache.write(joinedThreadsCacheKey, """[
                {"channel_id":"c","id":"first","reply_count":1,"content":"plain-excerpt"},
                {"channel_id":"e","id":"second","reply_count":2,"content":"encrypted-excerpt"}
            ]""")
            assertFalse("excerpt" in cache.db.file.readBytes().decodeToString())
            cache.write(members, """[{"channel_id":"e","user_id":"me"}]""")
            cache.db.close(erase = false)
            val reopened = DisplayCache(context, user)
            try {
                val restore = AndroidChannelCache(context, user).channels()
                assertEquals(setOf("e"), restore.readPositions?.keys)
                assertEquals(listOf(JoinedThread("second", "e", "", 2)), restore.joinedThreads)
                assertEquals(raw, reopened.read(messages))
                reopened.revoke(setOf("e"))
                assertEquals(emptyMap(), AndroidChannelCache(context, user).channels().readPositions)
                assertEquals(emptyList(), AndroidChannelCache(context, user).channels().joinedThreads)
            } finally {
                reopened.db.close(erase = false)
            }
        } finally {
            cache.db.close(erase = false)
        }
    }

    @Test fun cancelledThreadExitStillDeletesItsRowAfterAnotherChannelIsRevoked() = runBlocking {
        val cache = DisplayCache(context, user)
        try {
            val initial = listOf(JoinedThread("gone", "c", "", 1), JoinedThread("denied", "e", "", 2),
                JoinedThread("kept", "f", "", 3))
            cache.write(joinedThreadsCacheKey, encodeJoinedThreads(initial))
            val deleting = CompletableDeferred<Unit>()
            val finish = CompletableDeferred<Unit>()
            val threads = JoinedThreads(initial = initial, delete = { id ->
                deleting.complete(Unit)
                finish.await()
                cache.forgetJoinedThread(id)
            }) { error("offline") }
            val exit = launch { threads.removeThread("gone") }
            deleting.await()
            try {
                exit.cancel()
                threads.removeChannels(setOf("e"))
                cache.revoke(setOf("e"))
            } finally {
                finish.complete(Unit)
                exit.join()
            }
            cache.db.close(erase = false)
            val reopened = DisplayCache(context, user)
            try {
                assertEquals(listOf(initial.last()), AndroidChannelCache(context, user).channels().joinedThreads)
            } finally {
                reopened.db.close(erase = false)
            }
        } finally {
            cache.db.close(erase = false)
        }
    }

    @Test fun historyEvictionKeepsTheStartupReadPositions() {
        val db = DisplayDatabase.open(context, user, budget = 300)
        try {
            val cache = DisplayCache(context, user)
            val key = channelReadPositionsCacheKey(config)
            val readPositions = encodeChannelReadPositions(mapOf("c" to ChannelReadPosition(1, true)))
            cache.write(key, readPositions)
            db.transaction {
                put(DisplayWindow.messages("old", "c", raw.replace("body", "a".repeat(110)), false, false))
                put(DisplayWindow.messages("new", "c", raw.replace("body", "b".repeat(170)), false, false))
            }
            assertNull(db.transaction { read("old") })
            assertNotNull(db.transaction { read("new") })
            assertEquals(readPositions, cache.read(key))
        } finally {
            db.close(erase = false)
        }
    }

    @Test fun savingAnEmptyChannelShapeRevokesTheWindowWithoutAnObserver() {
        val cache = DisplayCache(context, user)
        cache.write(rooms, """[{"id":"c","channel_name":"general","is_dm":false,"encrypted":false}]""")
        cache.write(messages, raw)
        cache.write(rooms, "[]")
        cache.db.close(erase = false)
        assertNull(DisplayCache(context, user).read(messages))
    }

    @Test fun notificationDisplaySurvivesOnlyForConfirmedPlainChannels() {
        val notices = shapeCacheKey(config, "notifications")
        val cache = DisplayCache(context, user)
        cache.write(rooms, """[
            {"id":"c","channel_name":"general","is_dm":false,"encrypted":false},
            {"id":"dm","channel_name":"dm:a:b","is_dm":true,"encrypted":false},
            {"id":"e","channel_name":"hidden","is_dm":false,"encrypted":true}
        ]""")
        cache.write(notices, listOf("c", "dm", "e", "unknown").joinToString(",", "[", "]") {
            """{"id":"$it","channel_id":"$it","display_data":{"channel":{"channel_name":"room-$it"},"message":{"content":"text-$it"}}}"""
        })
        cache.db.close(erase = false)
        val restored = assertNotNull(DisplayCache(context, user).read(notices))
        assertTrue("room-c" in restored && "text-c" in restored)
        for (id in listOf("dm", "e", "unknown")) assertFalse("text-$id" in restored || "room-$id" in restored)
    }

    @Test fun filteredPageDoesNotClaimCoverage() {
        val input = """{"rows":[{"id":"m","channel_id":"c","content":"plain"}],"has_older":true,"oldest_id":"m","oldest_time":"time"}"""
        val filtered = DisplayWindow.messages("key", "c", input, true, false)
        assertEquals("""{"rows":[]}""", filtered.json)
        assertFalse(filtered.hasOlder)
        assertTrue(DisplayWindow.messages("key", "c", input, false, false).hasOlder)
    }

    @Test fun tombstoneWithRetainedMembershipCannotRestoreOrGrantAccess() {
        val cache = DisplayCache(context, user)
        cache.write(rooms, """[{"id":"c","channel_name":"general","is_dm":false,"encrypted":false}]""")
        cache.write(messages, raw)
        assertEquals(raw, cache.read(messages))
        val deleted = zoo.obj("id" to "c", "deleted_at" to "2026-12-01")
        cache.write(rooms, "[$deleted]")
        cache.allow(setOf("c"), listOf(deleted), listOf(zoo.obj("channel_id" to "c", "user_id" to "me")))
        cache.write(messages, raw)
        assertEquals("[]", cache.read(rooms))
        assertNull(cache.read(messages))
    }

    @Test fun incompleteLegacyChannelNeverImportsPlaintextOrAttachments() {
        legacy.write(rooms, """[{"id":"c"}]""")
        legacy.write(messages, """[{"id":"m","channel_id":"c","content":"private-text","attachments":["private-url"]}]""")
        val cache = DisplayCache(context, user)
        assertEquals("""{"rows":[]}""", cache.read(messages))
        assertFalse("private-" in cache.db.file.readBytes().decodeToString())
    }

    @Test fun viewingBeforeFirstImportProtectsTheWindowAcrossReaders() {
        val list = """[{"id":"c","channel_name":"general","is_dm":false,"encrypted":false}]"""
        val db = DisplayDatabase.open(context, user, budget = (list.length + raw.length).toLong())
        legacy.write(rooms, list)
        legacy.write(messages, raw)
        val cache = DisplayCache(context, user)
        cache.show("c", true)
        assertEquals(raw, DisplayCache(context, user).read(messages))
        db.transaction { put(DisplayWindow.messages("next", "c", raw, false, false)) }
        assertEquals(raw, cache.read(messages))
        assertNull(db.transaction { read("next") })
    }

    @Test fun evictingEmptyHomeCannotResurrectTheLegacyStartupWindow() {
        val key = zoo.homeTimelineCacheKey("home")
        val empty = """{"timeline":"home","posts":[]}"""
        val db = DisplayDatabase.open(context, user, budget = 64)
        legacy.write(zoo.legacyStartupHomeCacheKey, """{"timeline":"home","posts":[{"id":"old"}]}""")
        val cache = DisplayCache(context, user)
        // Leave the legacy file untouched: no migration mark exists for the fallback itself.
        cache.write(key, empty)
        db.transaction { put(DisplayWindow.messages("next", "c", raw, false, false)) }
        assertNull(cache.read(key))
        assertNotNull(legacy.read(zoo.legacyStartupHomeCacheKey))
        assertNull(cache.read(zoo.legacyStartupHomeCacheKey))
    }

    /** Replay the exact bound statements on the large host SQLite fixtures. Synthetic data only. */
    @Test fun bulkRevocationRewritesEachSummaryOnceAndEvictsOnlyTheOldestWindow() {
        for (removed in listOf(1, 8)) {
            val account = user.copy(userId = "fixture$removed")
            val trace = mutableListOf<String>()
            val db = DisplayDatabase.open(context, account, budget = 16_384) { sql, args ->
                val values = args.iterator()
                trace += Regex("[?]").replace(sql) {
                    when (val value = values.next()) {
                        null -> "NULL"
                        is Number -> value.toString()
                        is Boolean -> if (value) "1" else "0"
                        is ByteArray -> "X'" + value.joinToString("") { "%02x".format(it) } + "'"
                        else -> android.database.DatabaseUtils.sqlEscapeString(value.toString())
                    }
                }
            }
            val cache = DisplayCache(context, account)
            val cfg = zoo.Config(account.server, "/api/shapes", account.userId, false)
            val ids = (1..32).map { "room$it" }
            cache.write(shapeCacheKey(cfg, "channels"), kotlinx.serialization.json.JsonArray(
                ids.map { zoo.obj("id" to it) }).toString())
            cache.write(shapeCacheKey(cfg, "channel_users"), kotlinx.serialization.json.JsonArray(
                ids.map { zoo.obj("channel_id" to it, "user_id" to account.userId) }).toString())
            val readPositions = channelReadPositionsCacheKey(cfg)
            cache.write(readPositions, encodeChannelReadPositions(ids.associateWith { ChannelReadPosition(1L, true) }))
            cache.write(joinedThreadsCacheKey,
                encodeJoinedThreads(ids.map { JoinedThread("thread-$it", it, "", 1) }))
            db.transaction {
                ids.take(removed).forEach { put(DisplayWindow.messages("ref-$it", it, raw, true, false)) }
            }
            trace += "-- revoke"
            cache.revoke(ids.take(removed).toSet())
            assertEquals(4, trace.dropWhile { it != "-- revoke" }.count { it.startsWith("INSERT INTO windows") })
            trace += "-- prepare"
            cache.delete(readPositions)
            cache.delete(joinedThreadsCacheKey)
            val page = raw.replace("body", "x".repeat(8000))
            db.transaction { put(DisplayWindow.messages("oldest", "c", page, false, false)) }
            trace += "-- trim"
            db.transaction { put(DisplayWindow.messages("latest", "c", page, false, false)) }
            java.io.File("build/display-$removed.sql").writeText(trace.joinToString("\n"))
            assertNull(db.transaction { read("oldest") })
            assertNotNull(db.transaction { read("latest") })
            assertEquals(32 - removed, AndroidChannelCache(context, account).channels().memberships.size)
        }
    }

    @Test fun invalidLegacyScopeDoesNotPoisonOtherVersionsOrComeBack() {
        legacy.write(rooms, """[{"id":"c","channel_name":"general","is_dm":false,"encrypted":false}]""")
        legacy.write(messages, raw)
        val pins = channelPinCacheKey(user.server, user.userId)
        legacy.write(pins, "broken")
        val cache = DisplayCache(context, user)
        assertNull(cache.read(pins))
        legacy.write(pins, """{"version":1,"pins":["c"]}""")
        assertNull(cache.read(pins))
        assertEquals(raw, cache.read(messages))
        assertNull(legacy.read(messages))
        assertNull(legacy.read(rooms))
    }

    @Test fun encryptedAndDmSnapshotsKeepOnlyCiphertextAndRoutingFields() {
        val cache = DisplayCache(context, user)
        for (restriction in listOf("encrypted", "is_dm")) {
            cache.write(rooms, """[{"id":"c","$restriction":true}]""")
            cache.write(messages, """{"rows":[{"channel_id":"c","id":"m","ciphertext":{
                "algorithm":"m.megolm.v1.aes-sha2","sender_key":"sender","session_id":"session",
                "device_id":"device","ciphertext":"opaque","extra":"secret"},
                "content":"secret","display_data":{"excerpt":"secret"},"attachments":["secret"],
                "url":"secret","translation":"secret","search":"secret"},{"id":"p","channel_id":"c","content":"secret"}]}""")
            val saved = assertNotNull(cache.db.transaction { read(messages) })
            assertTrue("opaque" in saved)
            assertFalse("secret" in saved)
            assertFalse("secret" in cache.db.file.readBytes().decodeToString())
        }
    }
}
