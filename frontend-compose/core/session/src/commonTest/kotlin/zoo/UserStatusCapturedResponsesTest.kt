@file:OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)

package zoo

import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.*
import io.ktor.http.*
import kotlin.test.*
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject

/**
 * #1150（2e566e31）のバックエンドと Electric 1.8.1 から取った実際の応答と Shape の行で、版の読み取りと照合を確かめる。
 * PATCH・GET の `profile_rev` は数値、users Shape は文字列で届き、期限の書式も異なる。行は Electric の部分更新を
 * 挿入行に重ねた全体（Repository が保持する形）。値は本人の行の項目だけに絞った。
 */
class UserStatusCapturedResponsesTest {
    private val self = "00000000-0000-4000-8000-0000000000a1"

    // PATCH /api/users/me/profile の応答（base_rev 0 → 1 → 2 で A、B、A を保存）。
    private val patchA1 = """{"display_name":"Android Verify","dnd_until":null,"fields":{},"guest_kind":"none","id":"$self","preferences":{},"presence":"away","presence_override":"auto","profile_rev":1,"status_emoji":"📅","status_expires_at":null,"status_text":"会議中"}"""
    private val patchB2 = """{"display_name":"Android Verify","dnd_until":null,"fields":{},"guest_kind":"none","id":"$self","preferences":{},"presence":"away","presence_override":"auto","profile_rev":2,"status_emoji":"🍱","status_expires_at":"2030-01-01T00:00:00+00:00","status_text":"昼休み"}"""
    private val patchA3 = """{"display_name":"Android Verify","dnd_until":null,"fields":{},"guest_kind":"none","id":"$self","preferences":{},"presence":"away","presence_override":"auto","profile_rev":3,"status_emoji":"📅","status_expires_at":null,"status_text":"会議中"}"""

    // 古い base_rev（1）で送った PATCH の 409。
    private val conflict = """{"code":"profile_conflict","error":"profile_conflict","profile":{"display_name":"Android Verify","dnd_until":null,"fields":{},"guest_kind":"none","id":"$self","preferences":{},"presence":"away","presence_override":"auto","profile_rev":3,"status_emoji":"📅","status_expires_at":null,"status_text":"会議中"}}"""

    /** users Shape の本人の行（挿入時と、各更新を重ねた後）。 */
    private fun shapeRow(rev: Int, emoji: String, text: String, expires: String?) = json.parseToJsonElement(
        """{"app_id":null,"avatar_url":null,"bot_dm_enabled":"false","display_name":"Android Verify","guest_kind":"none","id":"$self","is_bot":"false","is_deactivated":"false","is_guest":"false","profile_fields":"{}","profile_rev":"$rev","status_emoji":"$emoji","status_expires_at":${expires?.let { "\"$it\"" } ?: "null"},"status_text":"$text","user_name":"android-verify"}""",
    ).jsonObject

    private val row0 = shapeRow(0, "", "", null)
    private val row1 = shapeRow(1, "📅", "会議中", null)
    private val row2 = shapeRow(2, "🍱", "昼休み", "2030-01-01 00:00:00+00")
    private val row3 = shapeRow(3, "📅", "会議中", null)

    private val a = UserStatus("📅", "会議中")
    private val b = UserStatus("🍱", "昼休み", 1_893_456_000_000)

    private fun response(raw: String) = json.parseToJsonElement(raw).jsonObject

    @Test
    fun responsesAndShapeRowsReadTheSameRevAndValue() {
        assertEquals(OwnUserStatus(a, 1), response(patchA1).ownUserStatus())
        assertEquals(OwnUserStatus(b, 2), response(patchB2).ownUserStatus())
        assertEquals(OwnUserStatus(a, 3), response(patchA3).ownUserStatus())
        assertEquals(OwnUserStatus(UserStatus.Empty, 0), row0.ownUserStatus())
        assertEquals(OwnUserStatus(b, 2), row2.ownUserStatus())
        assertEquals(OwnUserStatus(a, 3), ApiException(409, response(conflict)).profileConflict())
        // 409 でも別の理由（profile_conflict 以外）は現在値として扱わない。
        assertNull(ApiException(409, response("""{"error":"conflict"}""")).profileConflict())
    }

    @Test
    fun theBackToAOrderAndADelayedRowFollowTheRev() = runTest {
        val rows = MutableStateFlow(listOf(row0))
        val synced = MutableStateFlow<List<Row>?>(listOf(row0))
        val clock = UserStatusClock(rows, self, MutableStateFlow(0), backgroundScope, synced, now = { 0L })
        backgroundScope.launch { clock.statuses.collect {} }
        for (raw in listOf(patchA1, patchB2, patchA3)) clock.saved(response(raw).ownUserStatus(), UserStatus.Empty)
        runCurrent()
        // 名簿が A（版 1）、B（版 2）の順に追いつく間も、最後の保存（版 3 の A）を使う。
        for (row in listOf(row1, row2)) {
            rows.value = listOf(row); synced.value = listOf(row)
            runCurrent()
            assertEquals(OwnUserStatus(a, 3), clock.own.value.current)
            assertEquals(a, clock.statuses.value[self])
        }
        rows.value = listOf(row3); synced.value = listOf(row3)
        runCurrent()
        assertEquals(OwnUserStatus(a, 3), clock.own.value.current)
        // 遅れて届いた版 2 の行は無視する。
        rows.value = listOf(row2); synced.value = listOf(row2)
        runCurrent()
        assertEquals(OwnUserStatus(a, 3), clock.own.value.current)
        assertEquals(a, clock.statuses.value[self])
    }

    @Test
    fun aStaleSaveGetsTheCapturedConflict() = runTest {
        val sent = mutableListOf<JsonObject>()
        val http = HttpClient(MockEngine) {
            engine {
                dispatcher = kotlinx.coroutines.test.StandardTestDispatcher(testScheduler)
                addHandler { request ->
                    if (request.url.encodedPath != "/api/users/me/profile") kotlinx.coroutines.awaitCancellation()
                    sent += json.parseToJsonElement(request.body.toByteArray().decodeToString()).jsonObject
                    respond(conflict, HttpStatusCode.Conflict, headersOf(HttpHeaders.ContentType, "application/json"))
                }
            }
        }
        val session = Session(
            Repository(Config("https://zoo.test", "/shapes", self, false, txidMode = "none"), CapturedBrowser, http, backgroundScope),
            backgroundScope, Environment(),
        )
        val failure = assertFailsWith<UserStatusConflict> { session.saveUserStatus(UserStatus("🚃", "外出中"), 1) }
        assertEquals(JsonPrimitive(1), sent.single()["base_rev"])
        assertEquals(OwnUserStatus(a, 3), failure.current)
        runCurrent()
        assertEquals(OwnUserStatus(a, 3), session.ownUserStatus.value.current)
    }

    private object CapturedBrowser : Platform {
        override suspend fun headers() = emptyMap<String, String>()
        override suspend fun readCache(key: String): String? = null
        override suspend fun writeCache(key: String, value: String) {}
        override fun uuid() = "captured"
        override fun now() = "2026-12-29T05:00:00Z"
        override fun navigate(path: String) {}
        override fun action(name: String) {}
        override fun translate(key: String, args: Map<String, String>) = key
        override fun time(timestamp: String) = timestamp
        override fun day(timestamp: String) = timestamp
    }
}
