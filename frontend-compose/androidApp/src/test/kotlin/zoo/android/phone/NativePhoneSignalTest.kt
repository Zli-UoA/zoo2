package zoo.android.phone

import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlin.test.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import zoo.obj

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [28])
class NativePhoneSignalTest {
    @Test fun malformedSignalsDoNotInterruptParticipantEvents() = runBlocking {
        val events = mutableListOf<String>()
        val media = NativePhoneMedia(RuntimeEnvironment.getApplication(), { false }) { name, _ -> events.add(name) }
        try {
            media.command("rtc.event", obj(
                "event" to "room_state",
                "data" to obj(
                    "offerer_session_id" to "remote",
                    "participants" to JsonArray(listOf(obj("session_id" to "remote"))),
                ),
            ))
            for (signal in listOf(JsonArray(emptyList()), JsonNull)) {
                media.command("rtc.event", obj(
                    "event" to "signal",
                    "data" to obj("from_session_id" to "remote", "signal" to signal),
                ))
            }
            media.command("rtc.event", obj("event" to "participant_left", "data" to obj("session_id" to "remote")))
            assertEquals(listOf("ended"), events)
        } finally {
            media.close()
        }
    }
}
