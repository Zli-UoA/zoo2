package zoo.android.ui

import android.graphics.Bitmap
import android.graphics.Canvas
import android.view.View
import androidx.activity.ComponentActivity
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import java.io.File
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.padding
import androidx.compose.ui.unit.dp
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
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

    private fun dictionary(locale: String) = generateSequence(File("").absoluteFile) { it.parentFile }
        .first { File(it, "frontend/src/lib/i18n/locales/$locale.json").isFile }
        .resolve("frontend/src/lib/i18n/locales/$locale.json").readText().let { Json.parseToJsonElement(it).jsonObject }

    private val english = dictionary("en")

    /** 辞書を引く（アプリの translateDictionary と同じ。count が 1 なら _one、ほかは _other）。 */
    private fun lookup(key: String, args: Array<out Pair<String, String>>, words: JsonObject = english): String {
        fun find(path: String): String? {
            var value: JsonElement? = words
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
            ChannelSection("Pinned", listOf(ChannelItem("ops", "ops")), ChannelSectionKind.Pinned),
            ChannelSection("Joined", listOf(ChannelItem("dev", "dev", threads = listOf(ChannelThreadItem("t1", "Release checklist", 12))),
                ChannelItem("random", "random", unread = true))),
            ChannelSection("Direct messages", listOf(ChannelItem("dm", "mizuki", isUserName = true)), ChannelSectionKind.DirectMessages),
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

    /** 前回のアプリから引き継いだスラッシュコマンド（実行を確かめられない）。英語でも「送信を確認できない」と出し、戻す・確かめ直すは出さない。 */
    @Test fun restoredSlashCommandIsEnglish() {
        show(AndroidScreen.Conversation("dev", "dev", "", listOf(
            TimelineItem("m1", "mizuki", "I put the release notes draft here.", "11:02", dateDivider = "Today"),
            TimelineItem("p1", "you", "/deploy production", "11:10", delivery = EntryDelivery.Failed),
        ), InputState()))
        ui.onNodeWithText(lookup("android.message.unconfirmed", emptyArray())).assertExists()
        ui.onAllNodesWithText("送信", substring = true).assertCountEquals(0)
        ui.onNodeWithText(lookup("android.message.restoreDraft", emptyArray())).assertDoesNotExist()
        ui.onNodeWithText("Check again").assertDoesNotExist()
        capture("en-restored-command")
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
                ShareDestinationSheet("en", "Release notes draft", 2, listOf(ChannelSection("Joined", channels)), AndroidColors(false),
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

    /** ロック画面の着信（IncomingCallActivity と同じ引数）。チャンネルの招待文と応答・閉じるが英語になる。 */
    @Test fun incomingChannelCallIsEnglish() {
        val none = emptyArray<Pair<String, String>>()
        ui.setContent {
            CompositionLocalProvider(LocalAndroidTranslation provides { key, args -> lookup(key, args) }) {
                CallPage(AndroidScreen.Call("haru", incoming = true, hasUser = true,
                    status = lookup("sip.status.incoming", none), incomingChannel = "random"),
                    AndroidColors(dark = true), motion = false, remoteAudioLevel = { 0f }, dispatch = {},
                    answerLabel = lookup("sip.answer", none), dismissLabel = lookup("common.close", none))
            }
        }
        ui.onNodeWithText("#random\nharu is inviting you to a call").assertIsDisplayed()
        ui.onNodeWithText("Incoming call").assertIsDisplayed()
        ui.onNodeWithText("Answer").assertIsDisplayed()
        ui.onAllNodesWithText("招待", substring = true).assertCountEquals(0)
        capture("en-channel-call-incoming")
    }

    /**
     * ロック画面の着信（IncomingCallActivity と同じ IncomingCallFrame）。端末が日本語でアプリが繁体字中国語なら、
     * 招待文を繁体字中国語に訳し、文字の localeList も繁体字中国語にする（共通する漢字を日本語の字形で描かない）。
     */
    @Test
    @Config(qualifiers = "ja-rJP-w360dp-h760dp-xhdpi")
    fun incomingChannelCallKeepsTheTraditionalChineseLocale() {
        val chinese = dictionary("zh-Hant")
        val none = emptyArray<Pair<String, String>>()
        ui.setContent {
            IncomingCallFrame("zh-Hant", { key, args -> lookup(key, args, chinese) }, AndroidColors(dark = true)) {
                CallPage(AndroidScreen.Call("haru", incoming = true, hasUser = true,
                    status = lookup("sip.status.incoming", none, chinese), incomingChannel = "random"),
                    AndroidColors(dark = true), motion = false, remoteAudioLevel = { 0f }, dispatch = {},
                    answerLabel = lookup("sip.answer", none, chinese), dismissLabel = lookup("common.close", none, chinese))
            }
        }
        val invite = "#random\n" + lookup("call.incomingChannel", arrayOf("name" to "haru"), chinese)
        val layouts = mutableListOf<androidx.compose.ui.text.TextLayoutResult>()
        ui.onNodeWithText(invite, useUnmergedTree = true)
            .performSemanticsAction(androidx.compose.ui.semantics.SemanticsActions.GetTextLayoutResult) { it(layouts) }
        assertEquals(androidx.compose.ui.text.intl.LocaleList("zh-Hant"), layouts.single().layoutInput.style.localeList)
        ui.onAllNodesWithText("招待", substring = true).assertCountEquals(0)
        capture("zh-hant-channel-call-incoming")
    }

    @Test fun oneImageIsSingular() {
        ui.setContent {
            CompositionLocalProvider(LocalAndroidTranslation provides { key, args -> lookup(key, args) }) {
                ShareDestinationSheet("en", "Release notes draft", 1, listOf(ChannelSection("Joined", listOf(ChannelItem("dev", "dev")))),
                    AndroidColors(false), busy = false, error = null, cancel = {}) {}
            }
        }
        ui.onNodeWithText("1 image").assertExists()
        capture("en-share-one-image", dialog = true)
    }

    /** 名前のないリンク先の投稿の画像は、読み込み中の表示と TalkBack の説明が英語の「Image」になる。 */
    @Test fun linkedPostPreviewUnnamedImageIsEnglish() {
        val name = translatedTimelineMediaName(TimelineMediaKind.Image) { lookup(it, emptyArray()) }
        assertEquals("Image", name)
        val preview = object : PostPreviewSource {
            override fun watch(id: String) {}
            override fun release(id: String) {}
            override fun retry(id: String) {}
            override fun read(id: String) = PostPreview.Loaded("nagi", "The venue is five minutes from the north exit.", null, listOf(
                TimelineMedia("loading", name, TimelineMediaKind.Image, imageAspectRatio = 16f / 9f),
                TimelineMedia("blurred", name, TimelineMediaKind.Image, imageAspectRatio = 16f / 9f, blurhash = "LEHV6nWB2yk8pyo0adR*.7kCMdnj"),
            ))
        }
        ui.setContent {
            CompositionLocalProvider(LocalAndroidTranslation provides { key, args -> lookup(key, args) }, LocalPostPreviews provides preview) {
                AndroidScreens(AndroidScreen.Conversation("dev", "dev", "", listOf(
                    TimelineItem("m1", "mizuki", "Here's yesterday's announcement.", "11:02",
                        postLinks = listOf("https://zli.chat/home/posts/42" to "42")),
                ), InputState()), false, true, dispatch = {}, language = "en") { _, _ -> }
            }
        }
        ui.waitUntil(5_000) { ui.onAllNodesWithTag("media-blurhash", useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty() }
        ui.onAllNodesWithText("Image", useUnmergedTree = true).onFirst().assertExists()
        ui.onAllNodesWithContentDescription("Image", useUnmergedTree = true).onFirst().assertExists()
        ui.onAllNodesWithText("画像", substring = true, useUnmergedTree = true).assertCountEquals(0)
        ui.onAllNodesWithContentDescription("画像", substring = true, useUnmergedTree = true).assertCountEquals(0)
        capture("en-linked-post-unnamed-image")
    }

    /** 下のタブの名前も表示言語の localeList を持つ（中国語で日本語の字形にならない）。 */
    @Test
    @Config(qualifiers = "zh-rCN-w360dp-h760dp-xhdpi")
    fun navigationLabelsKeepTheChineseLocale() {
        val chinese = dictionary("zh-Hans")
        ui.setContent {
            CompositionLocalProvider(LocalAndroidTranslation provides { key, args -> lookup(key, args, chinese) }) {
                AndroidScreens(AndroidScreen.Channels(listOf(
                    ChannelSection("已加入", listOf(ChannelItem("dev", "dev"), ChannelItem("random", "random"))),
                )), false, true, dispatch = {}, language = "zh-Hans") { _, _ -> }
            }
        }
        val label = lookup("notifications.title", emptyArray(), chinese)
        val layouts = mutableListOf<androidx.compose.ui.text.TextLayoutResult>()
        ui.onNodeWithText(label, useUnmergedTree = true)
            .performSemanticsAction(androidx.compose.ui.semantics.SemanticsActions.GetTextLayoutResult) { it(layouts) }
        assertEquals(androidx.compose.ui.text.intl.LocaleList("zh-Hans"), layouts.single().layoutInput.style.localeList)
        capture("zh-hans-navigation")
    }

    @Test
    @Config(qualifiers = "zh-rCN-w1024dp-h768dp-xhdpi")
    fun navigationRailLabelsKeepTheChineseLocale() {
        val chinese = dictionary("zh-Hans")
        val list = AndroidScreen.Channels(listOf(
            ChannelSection("已加入", listOf(ChannelItem("dev", "dev"), ChannelItem("random", "random"))),
        ))
        ui.setContent {
            CompositionLocalProvider(LocalAndroidTranslation provides { key, args -> lookup(key, args, chinese) }) {
                AndroidScreens(list, false, true, dispatch = {}, language = "zh-Hans", sidebar = list) { _, _ -> }
            }
        }
        val label = lookup("settings.navTitle", emptyArray(), chinese)
        val layouts = mutableListOf<androidx.compose.ui.text.TextLayoutResult>()
        ui.onNodeWithText(label, useUnmergedTree = true)
            .performSemanticsAction(androidx.compose.ui.semantics.SemanticsActions.GetTextLayoutResult) { it(layouts) }
        assertEquals(androidx.compose.ui.text.intl.LocaleList("zh-Hans"), layouts.single().layoutInput.style.localeList)
        capture("zh-hans-tablet-navigation-rail")
    }

    /** 下のタブを、指定した言語と文字倍率で描き、タブの名前ごとの文字の配置を返す。 */
    private fun navigationLabelLayouts(fontScale: Float, locale: String = "en"): Map<String, androidx.compose.ui.text.TextLayoutResult> {
        val words = dictionary(locale)
        ui.setContent {
            val density = androidx.compose.ui.platform.LocalDensity.current
            CompositionLocalProvider(LocalAndroidTranslation provides { key, args -> lookup(key, args, words) },
                androidx.compose.ui.platform.LocalDensity provides androidx.compose.ui.unit.Density(density.density, fontScale)) {
                AndroidScreens(AndroidScreen.Channels(listOf(
                    ChannelSection("dev", listOf(ChannelItem("dev", "dev"), ChannelItem("random", "random"))),
                )), false, true, dispatch = {}, language = locale) { _, _ -> }
            }
        }
        return TopPage.entries.associate { page ->
            val label = lookup(page.translationKey, emptyArray(), words)
            val layouts = mutableListOf<androidx.compose.ui.text.TextLayoutResult>()
            // 見出しと同じ文字（Channels など）は、下のタブの方（後に描くもの）を使う。
            ui.onAllNodesWithText(label, useUnmergedTree = true).onLast()
                .performSemanticsAction(androidx.compose.ui.semantics.SemanticsActions.GetTextLayoutResult) { it(layouts) }
            label to layouts.single()
        }
    }

    /** どのタブの名前も末尾が切れず、文字の大きさはすべてのタブで同じ。 */
    private fun assertLabelsFitWithOneSize(layouts: Map<String, androidx.compose.ui.text.TextLayoutResult>) {
        layouts.forEach { (label, layout) ->
            assertEquals(label, layout.layoutInput.text.text)
            // BasicText の配置の結果は、中央ぞろえのために段落を最大幅で組むので、幅より短い 1 行の名前でも hasVisualOverflow が true になる。
            // 行数の上限を超えていないことと、各行が幅に収まることで、末尾が切れていないことを確かめる。
            assertEquals(label, false, layout.multiParagraph.didExceedMaxLines)
            assertEquals(label, true, (0 until layout.lineCount).all {
                layout.getLineRight(it) - layout.getLineLeft(it) <= layout.layoutInput.constraints.maxWidth })
            assertEquals(label, false, (0 until layout.lineCount).any { layout.isLineEllipsized(it) })
        }
        assertEquals(layouts.toString(), 1, layouts.values.map { it.layoutInput.style.fontSize }.distinct().size)
    }

    /**
     * 320dp・文字倍率 180% では、すべてのタブを 8sp にそろえ、8sp でも 1 行に入らない名前だけを折り返す
     * （末尾を切らない）。1 行に入る名前は 1 行のまま。
     */
    @Test
    @Config(qualifiers = "en-rUS-w320dp-h640dp-xhdpi")
    fun navigationLabelWrapsWhenTheSmallestSizeDoesNotFit() {
        val layouts = navigationLabelLayouts(1.8f)
        assertLabelsFitWithOneSize(layouts)
        assertEquals(8f, layouts.getValue("Notifications").layoutInput.style.fontSize.value)
        assertEquals(true, layouts.getValue("Notifications").lineCount > 1)
        assertEquals(1, layouts.getValue("Home").lineCount)
        capture("en-navigation-320dp-font-180")
    }

    /** 日本語でも、320dp・文字倍率 180% で末尾を切らず、大きさをそろえる。 */
    @Test
    @Config(qualifiers = "ja-rJP-w320dp-h640dp-xhdpi")
    fun japaneseNavigationLabelsFitAtTheLargestFontScale() {
        assertLabelsFitWithOneSize(navigationLabelLayouts(1.8f, "ja"))
        capture("ja-navigation-320dp-font-180")
    }

    /** 通常の文字倍率では、すべてのタブ（Notifications を含む）を同じ大きさの 1 行に収める。 */
    @Test
    @Config(qualifiers = "en-rUS-w360dp-h760dp-xhdpi")
    fun navigationLabelStaysOnOneLineAtTheNormalSize() {
        val layouts = navigationLabelLayouts(1f)
        assertLabelsFitWithOneSize(layouts)
        layouts.forEach { (label, layout) -> assertEquals(label, 1, layout.lineCount) }
        capture("en-navigation-normal")
    }

    /**
     * 共有先のシートは AndroidShell の外で描くので、シート自身が表示言語の文字スタイルを渡す。端末が日本語で
     * アプリが繁体字中国語なら、見出しの localeList を繁体字中国語にする（共通する漢字を日本語の字形で描かない）。
     */
    @Test
    @Config(qualifiers = "ja-rJP-w360dp-h760dp-xhdpi")
    fun shareSheetKeepsTheTraditionalChineseLocale() {
        val chinese = dictionary("zh-Hant")
        val channels = (1..6).map { ChannelItem("c$it", "channel-$it") } + ChannelItem("dm", "mizuki", isUserName = true, direct = true)
        ui.setContent {
            CompositionLocalProvider(LocalAndroidTranslation provides { key, args -> lookup(key, args, chinese) }) {
                ShareDestinationSheet("zh-Hant", "Release notes draft", 2, listOf(ChannelSection("已加入", channels)),
                    AndroidColors(false), busy = false, error = null, cancel = {}) {}
            }
        }
        val title = lookup("android.share.title", emptyArray(), chinese)
        val layouts = mutableListOf<androidx.compose.ui.text.TextLayoutResult>()
        ui.onNodeWithText(title, useUnmergedTree = true)
            .performSemanticsAction(androidx.compose.ui.semantics.SemanticsActions.GetTextLayoutResult) { it(layouts) }
        assertEquals(androidx.compose.ui.text.intl.LocaleList("zh-Hant"), layouts.single().layoutInput.style.localeList)
        capture("zh-hant-share-destinations", dialog = true)
    }

    /** 太字の範囲（開始と終了）。 */
    private fun boldRanges(label: androidx.compose.ui.text.AnnotatedString) = label.spanStyles
        .filter { it.item.fontWeight == androidx.compose.ui.text.font.FontWeight.Bold }.map { it.start to it.end }

    /** 名前が定型文の語と同じ（英語で by）でも、末尾に入れた名前だけを太字にする。 */
    @Test fun repostAttributionBoldsOnlyTheInsertedName() {
        val template = lookup("home.repostedBy", arrayOf("name" to repostNameMark))
        val label = repostAttributionLabel(template, "by")
        assertEquals("Reposted by by", label.text)
        assertEquals(listOf(12 to 14), boldRanges(label))
        // 日本語の普通の名前は、先頭の名前を太字にする。
        val japanese = repostAttributionLabel(lookup("home.repostedBy", arrayOf("name" to repostNameMark), dictionary("ja")), "haru")
        assertEquals("haruさんがリノート", japanese.text)
        assertEquals(listOf(0 to 4), boldRanges(japanese))

        ui.setContent {
            CompositionLocalProvider(LocalAndroidTranslation provides { key, args -> lookup(key, args) }) {
                androidx.compose.foundation.layout.Column(androidx.compose.ui.Modifier.background(androidx.compose.ui.graphics.Color.White).padding(16.dp)) {
                    RepostAttribution("by", null, AndroidColors(false))
                }
            }
        }
        val shown = ui.onNodeWithText("Reposted by by", useUnmergedTree = true).fetchSemanticsNode()
            .config[androidx.compose.ui.semantics.SemanticsProperties.Text].single()
        assertEquals(listOf(12 to 14), boldRanges(shown))
        capture("en-repost-name-by")
    }

    /** 画面の文字と読み上げのラベルに日本語（かな・漢字）が残っていないこと。 */
    private fun assertNoJapanese() {
        val japanese = Regex("[\\u3040-\\u30ff\\u4e00-\\u9fff]")
        val nodes = ui.onAllNodes(isRoot()).fetchSemanticsNodes().flatMap { root ->
            generateSequence(listOf(root)) { level -> level.flatMap { it.children }.takeIf(List<*>::isNotEmpty) }.flatten().toList()
        }
        val labels = nodes.flatMap { node ->
            node.config.getOrNull(androidx.compose.ui.semantics.SemanticsProperties.Text).orEmpty().map { it.text } +
                node.config.getOrNull(androidx.compose.ui.semantics.SemanticsProperties.ContentDescription).orEmpty()
        }
        assertEquals(emptyList<String>(), labels.filter { japanese.containsMatchIn(it) })
    }

    private val englishPost = TimelineItem("p1", "haru", "The venue is five minutes from the north exit.", "12:05",
        canReact = true, canRepost = true,
        postHeader = PostHeaderData("@haru", "11/21 12:05", PostAudience.Public, null, "zli.chat"))

    @Test fun bubbleIsEnglish() {
        show(AndroidScreen.Bubble(listOf(TimelineItem("b1", "mizuki", "typing the agenda", "11:02")), InputState(live = true), listOf("haru", "mizuki")))
        ui.onAllNodesWithText(lookup("bubbleChat.title", emptyArray())).assertCountEquals(2) // 見出しと下のタブ
        ui.onNodeWithContentDescription(lookup("bubbleChat.participants", emptyArray())).assertExists()
        ui.onNodeWithText(lookup("android.bubble.description", emptyArray())).assertExists()
        assertNoJapanese()
        capture("en-bubble")
    }

    @Test fun postDetailIsEnglish() {
        show(AndroidScreen.Post(englishPost, emptyList(), InputState()))
        ui.onNodeWithText(lookup("android.post.title", emptyArray())).assertExists()
        ui.onNodeWithContentDescription("Open post in browser").assertExists()
        ui.onNodeWithContentDescription(lookup("home.reply", emptyArray())).assertExists()
        ui.onNodeWithContentDescription(lookup("android.post.moreActions", emptyArray())).assertExists()
        assertNoJapanese()
        capture("en-post-detail")
    }

    @Test fun postActionSheetIsEnglish() {
        show(AndroidScreen.Post(englishPost, emptyList(), InputState()))
        ui.onNodeWithContentDescription(lookup("android.post.moreActions", emptyArray())).performClick()
        ui.onNodeWithText(lookup("home.copyContent", emptyArray())).assertExists()
        assertNoJapanese()
        capture("en-post-action-sheet", dialog = true)
    }

    @Test fun messageActionSheetIsEnglish() {
        show(AndroidScreen.Conversation("dev", "dev", "", listOf(
            TimelineItem("m1", "mizuki", "I put the release notes draft here.", "11:02", dateDivider = "Today", canReact = true),
        ), InputState()))
        ui.onNodeWithTag("timeline-entry-m1").performTouchInput { longClick() }
        ui.onNodeWithText(lookup("threads.open", emptyArray())).assertExists()
        ui.onNodeWithText(lookup("home.copyContent", emptyArray())).assertExists()
        assertNoJapanese()
        capture("en-message-action-sheet", dialog = true)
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
