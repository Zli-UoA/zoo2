package zoo.android.phone

import android.Manifest
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.rule.GrantPermissionRule
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.JsonArray
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import zoo.Row
import zoo.obj

@RunWith(AndroidJUnit4::class)
class NativePhoneConnectionTest {
    @get:Rule
    val microphonePermission = GrantPermissionRule.grant(Manifest.permission.RECORD_AUDIO)

    @Test fun nativePeersStayConnectedWhileCollectingStatistics() = runBlocking(Dispatchers.Main) {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val firstConnected = CompletableDeferred<Unit>()
        val secondConnected = CompletableDeferred<Unit>()
        val toFirst = Channel<Row>(Channel.UNLIMITED)
        val toSecond = Channel<Row>(Channel.UNLIMITED)
        val failures = mutableListOf<String>()

        fun peer(id: String, signals: Channel<Row>, established: CompletableDeferred<Unit>) =
            NativePhoneMedia(context, { true }) { event, payload ->
                when (event) {
                    "signal" -> signals.trySend(obj(
                        "event" to "signal",
                        "data" to obj("from_session_id" to id, "signal" to payload["signal"]),
                    ))
                    "connected" -> established.complete(Unit)
                    "failed" -> failures.add(id)
                }
            }

        val first = peer("a", toSecond, firstConnected)
        val second = peer("b", toFirst, secondConnected)
        val deliverToFirst = launch { for (signal in toFirst) first.command("rtc.event", signal) }
        val deliverToSecond = launch { for (signal in toSecond) second.command("rtc.event", signal) }
        try {
            withTimeout(45_000) {
                first.command("rtc.start", obj("session_id" to "a"))
                second.command("rtc.start", obj("session_id" to "b"))
                val state = obj("event" to "room_state", "data" to obj("participants" to JsonArray(
                    listOf(obj("session_id" to "a"), obj("session_id" to "b")),
                )))
                second.command("rtc.event", state)
                first.command("rtc.event", state)
                firstConnected.await()
                secondConnected.await()
                // Cover the immediate stats sample and at least one scheduled quality sample.
                delay(4_000)
                first.command("mute", obj("muted" to true))
                first.command("mute", obj("muted" to false))
                assertEquals(emptyList<String>(), failures)
            }
        } finally {
            deliverToFirst.cancelAndJoin()
            deliverToSecond.cancelAndJoin()
            first.close()
            second.close()
        }
    }
}
