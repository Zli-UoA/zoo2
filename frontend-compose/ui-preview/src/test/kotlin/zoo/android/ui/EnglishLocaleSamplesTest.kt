package zoo.android.ui

import android.graphics.Bitmap
import android.graphics.Canvas
import android.view.View
import androidx.activity.ComponentActivity
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import java.io.File
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/** 英語の辞書で描くと、ナビゲーション・入力欄・ボタンなどの固定の文言が英語になること。 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "en-rUS-w360dp-h760dp-xhdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class EnglishLocaleSamplesTest {
    @get:Rule val ui = createAndroidComposeRule<ComponentActivity>()

    private val english = generateSequence(File("").absoluteFile) { it.parentFile }
        .first { File(it, "frontend/src/lib/i18n/locales/en.json").isFile }
        .resolve("frontend/src/lib/i18n/locales/en.json").readText().let { Json.parseToJsonElement(it).jsonObject }

    /** 辞書を引く（アプリの translateDictionary と同じ。count が 1 なら _one、ほかは _other）。 */
    private fun lookup(key: String, args: Array<out Pair<String, String>>): String {
        fun find(path: String): String? {
            var value: JsonElement? = english
            path.split('.').forEach { value = (value as? JsonObject)?.get(it) }
            return (value as? JsonPrimitive)?.content
        }
        val count = args.toMap()["count"]?.toDoubleOrNull()
        var text = (if (count != null) find(key + if (count == 1.0) "_one" else "_other") else null) ?: find(key) ?: key
        args.forEach { (name, value) -> text = text.replace("{{$name}}", value) }
        return text
    }

    private fun show(screen: AndroidScreen) = ui.setContent {
        CompositionLocalProvider(LocalAndroidTranslation provides { key, args -> lookup(key, args) }) {
            AndroidScreens(screen, false, true, dispatch = {}, language = "en") { _, _ -> }
        }
    }

    @Test fun channelListIsEnglish() {
        show(AndroidScreen.Channels(listOf(
            ChannelSection("Pinned", listOf(ChannelItem("ops", "ops"))),
            ChannelSection("Joined", listOf(ChannelItem("dev", "dev", threads = listOf(ChannelThreadItem("t1", "Release checklist", 12))),
                ChannelItem("random", "random", unread = true))),
            ChannelSection("Direct messages", listOf(ChannelItem("dm", "mizuki", isUserName = true)), dm = true),
        ), moreThreads = true))
        ui.onAllNodesWithText("Channels").assertCountEquals(2) // 見出しと下のタブ
        ui.onAllNodesWithText("チャンネル", substring = true).assertCountEquals(0)
        capture("en-channels")
    }

    @Test fun conversationIsEnglish() {
        show(AndroidScreen.Conversation("dev", "dev", "", listOf(
            TimelineItem("m1", "mizuki", "I put the release notes draft here.", "11:02", dateDivider = "Today"),
        ), InputState()))
        ui.onAllNodesWithText("メッセージ", substring = true).assertCountEquals(0)
        capture("en-conversation")
    }

    @Test fun restoredSendRecheckIsEnglish() {
        show(AndroidScreen.Conversation("dev", "dev", "", listOf(
            TimelineItem("m1", "mizuki", "I put the release notes draft here.", "11:02", dateDivider = "Today"),
            TimelineItem("p1", "you", "Yesterday's minutes", "11:10", delivery = EntryDelivery.Sending, retryDelivery = {}),
        ), InputState()))
        ui.onNodeWithText("Couldn't confirm delivery").assertExists()
        ui.onNodeWithText("Check again").assertExists()
        capture("en-restored-send-recheck")
    }

    @Test
    @Config(qualifiers = "en-rUS-w1024dp-h768dp-xhdpi")
    fun tabletChannelPromptIsEnglish() {
        val list = AndroidScreen.Channels(listOf(
            ChannelSection("Joined", listOf(ChannelItem("dev", "dev"), ChannelItem("random", "random"))),
        ))
        ui.setContent {
            CompositionLocalProvider(LocalAndroidTranslation provides { key, args -> lookup(key, args) }) {
                AndroidScreens(list, false, true, dispatch = {}, language = "en", sidebar = list) { _, _ -> }
            }
        }
        ui.onAllNodesWithText("左のリスト", substring = true).assertCountEquals(0)
        capture("en-tablet-channels")
    }

    @Test fun profileFollowButtonIsEnglish() {
        show(AndroidScreen.Profile("haru", "Testing the Android app.", emptyList(), FollowState.Unfollow, handle = "@haru@social.example"))
        ui.onNodeWithText("Unfollow").assertExists()
        capture("en-profile")
    }

    @Test fun shareDestinationsAreEnglish() {
        val channels = (1..6).map { ChannelItem("c$it", "channel-$it") } + ChannelItem("dm", "mizuki", isUserName = true, direct = true)
        ui.setContent {
            CompositionLocalProvider(LocalAndroidTranslation provides { key, args -> lookup(key, args) }) {
                ShareDestinationSheet("Release notes draft", 2, listOf(ChannelSection("Joined", channels)), AndroidColors(false),
                    busy = false, error = null, cancel = {}) {}
            }
        }
        ui.onNodeWithText("Share to").assertExists()
        ui.onNodeWithText("2 images").assertExists()
        ui.onAllNodesWithText("共有", substring = true).assertCountEquals(0)
        capture("en-share-destinations", dialog = true)
    }

    @Test fun activeCallIsEnglish() {
        show(AndroidScreen.Call("haru", false, active = true, hasUser = true, minimize = true, pictureInPicture = true))
        ui.onAllNodesWithText("通話", substring = true).assertCountEquals(0)
        capture("en-call-active")
        // メニューは別のウィンドウに出るのでキャプチャには写らない。項目が英語になることだけ確かめる。
        ui.onNodeWithContentDescription("More actions").performClick()
        ui.onNodeWithText("Hide call screen").assertExists()
        ui.onNodeWithText("Show call in a small window").assertExists()
    }

    @Test fun oneImageIsSingular() {
        ui.setContent {
            CompositionLocalProvider(LocalAndroidTranslation provides { key, args -> lookup(key, args) }) {
                ShareDestinationSheet("Release notes draft", 1, listOf(ChannelSection("Joined", listOf(ChannelItem("dev", "dev")))),
                    AndroidColors(false), busy = false, error = null, cancel = {}) {}
            }
        }
        ui.onNodeWithText("1 image").assertExists()
        capture("en-share-one-image", dialog = true)
    }

    private fun capture(name: String, dialog: Boolean = false) {
        ui.runOnIdle {
            val view = ui.activity.findViewById<View>(android.R.id.content)
            val bitmap = Bitmap.createBitmap(view.width, view.height, Bitmap.Config.ARGB_8888)
            try {
                view.draw(Canvas(bitmap))
                if (dialog) org.robolectric.shadows.ShadowDialog.getLatestDialog()?.window?.decorView?.draw(Canvas(bitmap))
                val out = File("build/reports/android-ui").apply { mkdirs() }
                out.resolve("$name.png").outputStream().use { check(bitmap.compress(Bitmap.CompressFormat.PNG, 100, it)) }
            } finally { bitmap.recycle() }
        }
    }
}
