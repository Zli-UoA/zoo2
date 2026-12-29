package zoo.android.ui

import android.graphics.Bitmap
import android.view.View
import android.view.inspector.WindowInspector
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputConnection
import androidx.activity.ComponentActivity
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.Image
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.ExperimentalComposeUiApi
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.platform.InterceptPlatformTextInput
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.unit.dp
import androidx.core.graphics.Insets
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import java.io.File
import kotlinx.coroutines.awaitCancellation
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import zoo.obj

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "ja-rJP-w360dp-h760dp-xhdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class ActivityPubComposerSampleTest {
    @get:Rule val ui = createAndroidComposeRule<ComponentActivity>()

    @Test
    fun capturesTheActivityPubHomeInBothThemes() {
        var dark by mutableStateOf(false)
        val posts = listOf(
            TimelineItem("one", "はる", "週末の展示は10時からです。入口でお待ちしています。", "10:00",
                canReact = true, canRepost = true, postAuthor = obj("id" to "haru"),
                postHeader = PostHeaderData("@haru", "10:00", PostAudience.Public, null, "zli.chat")),
            TimelineItem("two", "みずき", "読書会の案内をまとめました。\n来週またお会いしましょう。", "9:45",
                canReact = true, canRepost = true, postAuthor = obj("id" to "mizuki"),
                postHeader = PostHeaderData("@mizuki@social.example", "9:45", PostAudience.Public, null, "social.example"),
                media = listOf(TimelineMedia("gallery", "展示会場", TimelineMediaKind.Image,
                    localImage = sampleAvatar(0xffb8d8e1.toInt(), 0xff3b6a62.toInt()), imageAspectRatio = 1.7f))),
            TimelineItem("three", "りん", "明日は雨の予報です。気をつけてお越しください。", "9:12",
                canReact = true, canRepost = true, postAuthor = obj("id" to "rin"),
                postHeader = PostHeaderData("@rin", "9:12", PostAudience.Public, null, "zli.chat")),
        )
        ui.setContent {
            AndroidScreens(AndroidScreen.Home(posts, "local"), dark, true, {}, language = "ja") { _, _ -> }
        }
        ui.onNodeWithText("ローカル").assertIsSelected()
        capture("activitypub-polish-home-light")
        ui.runOnIdle { dark = true }
        capture("activitypub-polish-home-dark")
    }

    @Test
    fun replyHintLeavesTheTypedTextAvailableToAccessibility() {
        var input by mutableStateOf(InputState())
        val post = TimelineItem("one", "はる", "展示の準備", "10:00")
        ui.setContent {
            AndroidScreens(AndroidScreen.Post(post, emptyList(), input), false, true, language = "ja",
                dispatch = { if (it is AndroidUiAction.TextChanged) input = input.copy(text = it.text) }) { _, _ -> }
        }
        val hint = ui.onNodeWithText("はるさんに返信", useUnmergedTree = true)
        hint.assertIsDisplayed()
        // 投稿返信の送信契約は本文のみ。会話と同じ操作列に、使えない添付操作を置かない。
        ui.onNodeWithContentDescription("ファイルを添付").assertDoesNotExist()
        ui.onNodeWithContentDescription("写真を選択").assertDoesNotExist()
        val field = ui.onNode(hasSetTextAction()).performClick()
        ui.onNodeWithContentDescription("絵文字").assertIsEnabled()
        val send = ui.onNodeWithContentDescription("送信").assertIsNotEnabled()
        field.performTextInput("会場の準備ができました")
        send.assertIsEnabled().assertTouchWidthIsEqualTo(48.dp)
        field.assertTextContains("会場の準備ができました")
            .assert(SemanticsMatcher.keyNotDefined(SemanticsProperties.ContentDescription))
        hint.assertDoesNotExist()
    }

    @Test
    @Config(qualifiers = "ja-rJP-w320dp-h700dp-xhdpi")
    fun postAndExpandedReplyOfferTheSameToolsWhenAttachmentHandlingIsAvailable() {
        val root = TimelineItem("one", "はる", "展示の準備", "10:00")
        val input = InputState("あした", postAttachmentsAvailable = true)
        val actions = mutableListOf<AndroidUiAction>()
        var reply by mutableStateOf(false)
        var dark by mutableStateOf(false)
        ui.setContent {
            val page = if (reply) AndroidScreen.Post(root, emptyList(), input)
                else AndroidScreen.NewPost(input, emptyList(), false, visibility = "public")
            AndroidScreens(page, dark, true, language = "ja", dispatch = { actions += it }) { _, _ -> }
        }
        for (isReply in listOf(false, true)) {
            ui.runOnIdle { reply = isReply }
            if (isReply) {
                ui.onNodeWithText("あした").assertIsDisplayed()
                val send = ui.onNodeWithContentDescription("送信").assertIsEnabled()
                val position = send.fetchSemanticsNode().touchBoundsInRoot
                ui.onNodeWithContentDescription("写真を選択").assertDoesNotExist()
                ui.onNode(hasSetTextAction()).performClick()
                assertEquals(position.right, send.fetchSemanticsNode().touchBoundsInRoot.right)
            }
            val labels = if (isReply) listOf("ファイルを添付", "写真を選択", "絵文字", "書式設定を表示する")
                else listOf("ファイルを添付", "写真を選択", "書式設定を表示する", "絵文字")
            val buttons = labels.map {
                val target = if (isReply) hasContentDescription(it)
                    else hasAnyAncestor(hasTestTag("post-tools")) and hasContentDescription(it)
                ui.onNode(target).assertIsDisplayed()
                    .assertTouchWidthIsEqualTo(48.dp).assertTouchHeightIsEqualTo(48.dp)
            }
            buttons.zipWithNext().forEach { (left, right) ->
                check(left.fetchSemanticsNode().touchBoundsInRoot.right <= right.fetchSemanticsNode().touchBoundsInRoot.left)
            }
            val submit = if (isReply) ui.onNodeWithContentDescription("送信") else ui.onNodeWithText("投稿")
            submit.assertIsEnabled().assertTouchHeightIsEqualTo(48.dp)
            val toolsEnd = buttons.last().fetchSemanticsNode().touchBoundsInRoot.right
            check(toolsEnd <= submit.fetchSemanticsNode().touchBoundsInRoot.left)
            val kind = if (isReply) "reply" else "post"
            for ((night, theme) in listOf(false to "light", true to "dark")) {
                ui.runOnIdle { dark = night }
                capture("activitypub-tools-$kind-$theme")
            }
            ui.runOnIdle { actions.clear() }
            buttons[0].performClick()
            buttons[1].performClick()
            buttons[labels.indexOf("書式設定を表示する")].performClick()
            ui.onNodeWithTag("format-toolbar").assertIsDisplayed()
            ui.onNodeWithTag("format-close").performClick()
            buttons[labels.indexOf("絵文字")].performClick()
            ui.runOnIdle {
                assertEquals(listOf(AndroidUiAction.UseInputTool(InputTool.Attach), AndroidUiAction.SystemPhotos,
                    AndroidUiAction.UseInputTool(InputTool.Emoji)),
                    actions.filter { it is AndroidUiAction.UseInputTool || it == AndroidUiAction.SystemPhotos })
            }
        }
    }

    @Test
    fun closingChannelSheetKeepsTheFirstChoiceWhenAnotherRowIsTapped() {
        val choices = mutableListOf<String?>()
        var post by mutableStateOf(AndroidScreen.NewPost(InputState(), emptyList(), false, "public",
            channels = listOf(SelectionItem("one", "展示"), SelectionItem("two", "案内"))))
        ui.setContent {
            AndroidScreens(post, dark = false, foreground = true, language = "ja", dispatch = { action ->
                if (action is AndroidUiAction.SelectPostChannel) {
                    choices += action.id
                    post = post.copy(channelId = action.id)
                }
            }) { _, _ -> }
        }
        ui.onNodeWithContentDescription("連携先チャンネル：紐づけなし").performClick()
        ui.onNodeWithText("#展示").assertIsDisplayed()
        ui.mainClock.autoAdvance = false
        try {
            ui.onNodeWithText("#展示").performSemanticsAction(SemanticsActions.OnClick)
            ui.mainClock.advanceTimeByFrame()
            ui.onNodeWithText("#案内").assertIsDisplayed()
                .performSemanticsAction(SemanticsActions.OnClick)
        } finally {
            ui.mainClock.autoAdvance = true
        }
        ui.onNodeWithTag("post-channel-sheet").assertDoesNotExist()
        ui.onNodeWithContentDescription("連携先チャンネル：展示").assertIsSelected()
        assertEquals(listOf("one"), choices)
    }

    @Test
    fun lightComposer() {
        captureComposer(dark = false, suffix = "light", menuCapture = true)
    }

    @Test
    fun darkComposer() {
        captureComposer(dark = true, suffix = "dark", menuCapture = true)
    }

    @Test
    @Config(qualifiers = "ja-rJP-w320dp-h700dp-xhdpi")
    fun narrowComposerWithLargeText() {
        org.robolectric.RuntimeEnvironment.setFontScale(2f)
        captureComposer(dark = true, suffix = "320-large-dark")
    }

    @Test
    @Config(qualifiers = "ja-rJP-w320dp-h700dp-xhdpi")
    fun narrowLightComposerWithLargeText() {
        org.robolectric.RuntimeEnvironment.setFontScale(2f)
        captureComposer(dark = false, suffix = "320-large-light")
    }

    @Test
    @Config(qualifiers = "ja-rJP-w720dp-h820dp-xhdpi")
    fun wideComposer() {
        captureComposer(dark = false, suffix = "720-light")
    }

    private fun captureComposer(dark: Boolean, suffix: String, menuCapture: Boolean = false) {
        val photo = RecentPhoto("photo", "展示会場.jpg")
        val channel = "週末の展示と地域イベントを企画するチャンネル"
        var screen by mutableStateOf(AndroidScreen.NewPost(InputState(), emptyList(), false,
            visibility = "public", federate = true,
            channels = listOf(SelectionItem("photos", channel)) +
                if (menuCapture) List(28) { SelectionItem("other-$it", "チャンネル ${it + 1}") } else emptyList()))
        ui.setContent {
            AndroidScreens(screen, dark, true, language = "ja", dispatch = { action ->
                when (action) {
                    is AndroidUiAction.TextChanged -> screen = screen.copy(input = screen.input.copy(text = action.text))
                    is AndroidUiAction.SelectInput -> screen = screen.copy(input = screen.input.copy(selection = action.range))
                    is AndroidUiAction.SelectPostChannel -> screen = screen.copy(channelId = action.id)
                    is AndroidUiAction.SelectPostVisibility -> screen = screen.copy(visibility = action.id)
                    else -> Unit
                }
            }) { _, modifier ->
                Canvas(modifier) {
                    drawRect(Color(0xffb8d8e1))
                    drawCircle(Color(0xffffe6a0), size.minDimension * 0.1f, Offset(size.width * .72f, size.height * .25f))
                    drawPath(Path().apply {
                        moveTo(0f, size.height * .75f)
                        lineTo(size.width * .4f, size.height * .32f)
                        lineTo(size.width * .74f, size.height * .7f)
                        lineTo(size.width, size.height * .45f)
                        lineTo(size.width, size.height)
                        lineTo(0f, size.height)
                        close()
                    }, Color(0xff3b6a62))
                }
            }
        }
        val body = ui.onNodeWithTag("post-body")
        val post = ui.onNodeWithText("投稿")
        ui.onNodeWithText("新しい投稿").assertIsDisplayed()
        ui.onNodeWithContentDescription("公開範囲：パブリック").assertWidthIsEqualTo(48.dp)
        ui.onNodeWithContentDescription("ActivityPub で配信").assertIsOn()
        post.assertIsNotEnabled()
        val unlinked = ui.onNodeWithContentDescription("連携先チャンネル：紐づけなし")
        unlinked.assertIsNotSelected()
            .assert(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, "折りたたみ済み"))
        check(unlinked.fetchSemanticsNode().touchBoundsInRoot.height >= with(ui.density) { 48.dp.toPx() })
        val normalPost = post.getUnclippedBoundsInRoot()
        assertMatchingActionSurfaces()
        val selector = unlinked.getUnclippedBoundsInRoot()
        val tools = ui.onNodeWithTag("post-tools-surface").getUnclippedBoundsInRoot()
        if (suffix == "720-light") {
            assertEquals(tools.top, selector.top)
            check(tools.right <= selector.left)
            check(selector.right <= normalPost.left)
        } else {
            assertEquals(8.dp, tools.top - selector.bottom)
        }
        val editorSurface = ui.onNodeWithTag("post-body-surface")
        val attachmentArea = ui.onNodeWithTag("post-attachments")
        fun attachmentGap() = attachmentArea.getUnclippedBoundsInRoot().top - editorSurface.getUnclippedBoundsInRoot().bottom
        assertEquals(0.dp, attachmentGap())
        fun actionGapAfterContent() = ui.onNodeWithTag("post-actions").getUnclippedBoundsInRoot().top - attachmentArea.getUnclippedBoundsInRoot().bottom
        check(actionGapAfterContent() >= 8.dp)
        capture("activitypub-compose-normal-$suffix")
        unlinked.performClick()
        val search = ui.onNodeWithTag("post-channel-search").assertIsDisplayed()
        if (menuCapture) {
            val options = ui.onNodeWithTag("post-channel-options")
            val searchTop = search.getUnclippedBoundsInRoot().top
            check(options.getUnclippedBoundsInRoot().bottom <= searchTop)
            options.performScrollToNode(hasText("#チャンネル 28"))
            ui.onNodeWithText("#チャンネル 28").assertIsDisplayed()
            search.assertIsDisplayed()
            assertEquals(searchTop, search.getUnclippedBoundsInRoot().top)

            search.performClick().performTextInput("チャンネル")
            ui.onNode(hasText("紐づけなし") and hasAnyAncestor(hasTestTag("post-channel-options"))).assertIsDisplayed()
            search.performTextReplacement("存在しない")
            ui.onNodeWithTag("post-channel-empty").assertIsDisplayed()
            ui.onNodeWithText("#$channel").assertDoesNotExist()
            search.performTextReplacement("#地域")
        }
        val channelOption = ui.onNodeWithText("#$channel").assertIsDisplayed().assertIsNotSelected()
        channelOption.assert(SemanticsMatcher.expectValue(SemanticsProperties.Role, Role.Button))
        check(channelOption.fetchSemanticsNode().touchBoundsInRoot.height >= with(ui.density) { 48.dp.toPx() })
        channelOption.performClick()
        search.assertDoesNotExist()
        val linked = ui.onNodeWithContentDescription("連携先チャンネル：$channel")
        linked.assertIsDisplayed().assertIsSelected()
        if (menuCapture) capture("activitypub-channel-selected-$suffix")
        linked.performClick()
        ui.onNodeWithText("#$channel").assertIsSelected()
        ui.onNodeWithText("紐づけなし").performClick()
        ui.runOnIdle { screen = screen.copy(channelPending = true) }
        ui.onNodeWithContentDescription("連携先チャンネル：読み込み中").assertIsDisplayed().assertIsNotSelected()
        ui.runOnIdle { screen = screen.copy(channelPending = false) }
        unlinked.assertIsNotSelected()

        body.performClick().performTextInput("週末の展示は10時からです。入口でお待ちしています。")
        body.assertIsFocused()
        post.assertIsEnabled()
        capture("activitypub-compose-editing-$suffix")

        ui.onNodeWithTag("format-toggle").performClick()
        ui.onNodeWithTag("format-toolbar").assertIsDisplayed()
        post.assertIsEnabled().assertIsDisplayed()
        assertEquals(normalPost, post.getUnclippedBoundsInRoot())
        assertMatchingActionSurfaces()
        body.performTextInputSelection(TextRange(0, 5))
        ui.onNodeWithTag("format-Bold").performClick()
        capture("activitypub-compose-format-$suffix")
        ui.onNodeWithTag("format-close").performClick()
        ui.onNodeWithTag("format-toolbar").assertDoesNotExist()

        ui.runOnIdle {
            screen = screen.copy(attached = listOf(photo, photo.copy(id = "retry", label = "案内板.jpg", failed = true)))
        }
        ui.onNodeWithContentDescription("展示会場.jpgを添付から外す").assertIsDisplayed()
        assertEquals(8.dp, attachmentGap())
        check(actionGapAfterContent() >= 8.dp)
        val retry = ui.onNodeWithContentDescription("案内板.jpgのアップロードを再試行")
        val remove = ui.onNodeWithContentDescription("案内板.jpgを添付から外す")
        retry.assertWidthIsEqualTo(48.dp).assertHeightIsEqualTo(48.dp)
        remove.assertWidthIsEqualTo(48.dp).assertHeightIsEqualTo(48.dp)
        check(!retry.fetchSemanticsNode().touchBoundsInRoot.overlaps(remove.fetchSemanticsNode().touchBoundsInRoot))
        post.assertIsDisplayed()
        capture("activitypub-compose-attachment-$suffix")

        ui.onNodeWithContentDescription("公開範囲：パブリック").performClick()
        ui.onNodeWithText("パブリック").assertIsSelected()
        if (menuCapture) capture("activitypub-compose-audience-$suffix", menu = true)
        val bodyWithDestination = editorSurface.getUnclippedBoundsInRoot().top
        ui.onNodeWithText("フォロワー").performClick()
        assertEquals(bodyWithDestination, editorSurface.getUnclippedBoundsInRoot().top)
        ui.onNodeWithContentDescription("公開範囲：フォロワー").assertIsDisplayed()
        ui.onNodeWithContentDescription("連携先チャンネル：紐づけなし").assertDoesNotExist()
    }

    @Test
    @OptIn(ExperimentalComposeUiApi::class)
    fun formattingPreservesCompositionAndSendsTheEditedDraft() {
        var input by mutableStateOf(InputState())
        var sent: String? = null
        lateinit var connection: InputConnection
        ui.setContent {
            InterceptPlatformTextInput({ request, _ ->
                connection = request.createInputConnection(EditorInfo())
                awaitCancellation()
            }) {
                AndroidScreens(AndroidScreen.NewPost(input, emptyList(), false), false, true, language = "ja",
                    dispatch = { action ->
                        when (action) {
                            is AndroidUiAction.TextChanged -> input = input.copy(text = action.text)
                            is AndroidUiAction.SelectInput -> input = input.copy(selection = action.range)
                            AndroidUiAction.UseInputTool(InputTool.Send) -> sent = input.text
                            else -> Unit
                        }
                    }) { _, _ -> }
            }
        }
        val body = ui.onNodeWithTag("post-body")
        ui.onNodeWithTag("format-toggle").performClick()
        body.assertIsFocused()
        ui.runOnIdle { connection.setComposingText("展示", 1) }
        val bold = ui.onNodeWithTag("format-Bold").assertIsNotEnabled()
        ui.runOnIdle {
            assertEquals("展示", input.text)
            connection.finishComposingText()
        }
        body.performTextInputSelection(TextRange(0, 2))
        bold.assertIsEnabled().performClick()
        ui.runOnIdle {
            assertEquals("**展示**", input.text)
            assertEquals(TextRange(2, 4), input.selection)
        }
        body.performTextInputSelection(TextRange(6))
        ui.onNodeWithTag("format-Italic").performClick()
        ui.runOnIdle {
            assertEquals(TextRange(9), input.selection)
            connection.commitText("案内", 1)
        }
        body.assertIsFocused()
        ui.onNodeWithText("投稿").performClick()
        ui.runOnIdle { assertEquals("**展示**<i>案内</i>", sent) }
    }

    @Test
    @Config(qualifiers = "ja-rJP-w320dp-h700dp-xhdpi")
    fun longPostScrollsItsSelectionAndAttachmentsAboveTheIme() {
        org.robolectric.RuntimeEnvironment.setFontScale(2f)
        captureLongPostWithIme("320-large")
    }

    @Test
    fun longPostWithImeAtDefaultTextSize() = captureLongPostWithIme("360")

    @Test
    @Config(qualifiers = "ja-rJP-w320dp-h520dp-xhdpi")
    fun compactWindowLeavesPhotoAndQuoteActionsReachableAboveTheKeyboard() {
        val quote = TimelineItem("source", "はる", "引用元", "10:00")
        val screen = AndroidScreen.NewPost(InputState("本文"), emptyList(), true,
            visibility = "public", quoting = quote, attached = listOf(RecentPhoto("f", "案内.jpg", failed = true)))
        ui.setContent { AndroidScreens(screen, false, true, language = "ja", dispatch = {}) { _, _ -> } }
        ui.runOnIdle {
            ViewCompat.dispatchApplyWindowInsets(ui.activity.findViewById(android.R.id.content),
                WindowInsetsCompat.Builder().setInsets(WindowInsetsCompat.Type.ime(), Insets.of(0, 0, 0, 560))
                    .setVisible(WindowInsetsCompat.Type.ime(), true).build())
        }
        ui.onNodeWithTag("post-attachments").assertHeightIsAtLeast(48.dp)
        ui.onNodeWithContentDescription("引用元を外す").performScrollTo().assertIsDisplayed()
        ui.onNodeWithText("写真を選択").performScrollTo().assertIsDisplayed()
        for (label in listOf("案内.jpgのアップロードを再試行", "案内.jpgを添付から外す",
            "案内.jpgの説明を編集", "案内.jpgをセンシティブに指定")) {
            ui.onNodeWithContentDescription(label).performScrollTo().assertIsDisplayed().assertHasClickAction()
        }
        ui.onNodeWithTag("post-body").performScrollTo().assertIsDisplayed()
        ui.onNodeWithText("投稿").assertIsDisplayed()
    }

    @OptIn(ExperimentalComposeUiApi::class)
    private fun captureLongPostWithIme(size: String) {
        var photo by mutableStateOf(RecentPhoto("photo", "展示.jpg"))
        var dark by mutableStateOf(false)
        var input by mutableStateOf(InputState())
        lateinit var connection: InputConnection
        val draft = List(28) { "展示会の準備について" }.joinToString("\n") + "\nお知らせ"
        ui.setContent {
            InterceptPlatformTextInput({ request, _ ->
                connection = request.createInputConnection(EditorInfo())
                awaitCancellation()
            }) {
                AndroidScreens(
                    AndroidScreen.NewPost(input, emptyList(), false, visibility = "public",
                        attached = listOf(photo), federate = true),
                    dark, true, language = "ja", dispatch = { action ->
                        when (action) {
                            is AndroidUiAction.TextChanged -> input = input.copy(text = action.text)
                            is AndroidUiAction.SelectInput -> input = input.copy(selection = action.range)
                            is AndroidUiAction.DescribePhoto -> photo = photo.copy(description = action.description)
                            is AndroidUiAction.SetPhotoSensitive -> photo = photo.copy(sensitive = action.sensitive)
                            else -> Unit
                        }
                    },
                ) { _, modifier -> Canvas(modifier) { drawRect(Color(0xff3b6a62)) } }
            }
        }
        val body = ui.onNodeWithTag("post-body")
        val post = ui.onNodeWithText("投稿")
        body.performClick()
        val imeHeight = 480
        ui.runOnIdle {
            val content = ui.activity.findViewById<View>(android.R.id.content)
            val insets = WindowInsetsCompat.Builder()
                .setInsets(WindowInsetsCompat.Type.ime(), Insets.of(0, 0, 0, imeHeight))
                .setVisible(WindowInsetsCompat.Type.ime(), true)
                .build()
            ViewCompat.dispatchApplyWindowInsets(content, insets)
        }
        val editor = body.getUnclippedBoundsInRoot()
        val attachment = ui.onNodeWithContentDescription("展示.jpgを添付から外す")
        val attachmentBounds = attachment.getUnclippedBoundsInRoot()
        ui.runOnIdle { connection.commitText(draft, 1) }
        post.assertIsDisplayed().assertIsEnabled()
        val actions = ui.onNodeWithTag("post-actions")
        val postBottom = actions.fetchSemanticsNode().boundsInRoot.bottom
        val rootBottom = ui.onRoot().fetchSemanticsNode().boundsInRoot.bottom
        val margin = AndroidControlSize.postActionInset.value * ui.activity.resources.displayMetrics.density
        assertEquals(imeHeight + margin, rootBottom - postBottom, 1f)
        assertMatchingActionSurfaces()
        val attachments = ui.onNodeWithTag("post-attachments").getUnclippedBoundsInRoot()
        check(actions.getUnclippedBoundsInRoot().top - attachments.bottom >= 8.dp)
        assertEquals(editor, body.getUnclippedBoundsInRoot())
        body.performTextInputSelection(TextRange(draft.length - 4, draft.length))
        body.assertIsFocused()
        ui.runOnIdle { assertEquals(TextRange(draft.length - 4, draft.length), input.selection) }
        capture("activitypub-compose-long-ime-$size-light", imeHeight = imeHeight)
        ui.runOnIdle { dark = true }
        capture("activitypub-compose-long-ime-$size-dark", imeHeight = imeHeight, dark = true)
        body.performTouchInput { swipeDown(startY = height * .2f, endY = height * .85f) }
        attachment.assertIsDisplayed()
        assertEquals(attachmentBounds, attachment.getUnclippedBoundsInRoot())
        post.assertIsDisplayed()
        capture("activitypub-compose-long-attachment-ime-$size-dark", imeHeight = imeHeight, dark = true)
        ui.onNodeWithContentDescription("展示.jpgの説明を編集").performScrollTo().assertIsDisplayed().assertHeightIsEqualTo(48.dp)
        ui.onNodeWithContentDescription("展示.jpgをセンシティブに指定").assertIsDisplayed().performClick()
        ui.onNodeWithContentDescription("展示.jpgのセンシティブ指定を解除").assertIsDisplayed()
        ui.onNodeWithContentDescription("展示.jpgの説明を編集").performClick()
        val description = ui.onNodeWithContentDescription("画像の説明 · 展示.jpg")
        description.assertIsDisplayed().performTextInput("展示台に並んだ作品")
        ui.onNodeWithText("完了").performScrollTo().performClick()
        description.assertDoesNotExist()
        ui.runOnIdle {
            assertEquals("展示台に並んだ作品", photo.description)
            check(photo.sensitive)
            assertEquals(draft, input.text)
        }
        post.assertIsDisplayed()

        ui.runOnIdle { input = input.copy(text = "あ".repeat(990), selection = TextRange(990)) }
        ui.onNodeWithText("残り10文字").assertIsDisplayed()
        post.assertIsDisplayed().assertIsEnabled()
    }

    @Test
    @Config(qualifiers = "ja-rJP-w320dp-h1200dp-xhdpi")
    fun draftFramesMatchPostedPortraitLandscapeAndThreePhotos() {
        val pixels = listOf(90 to 180, 240 to 90, 120 to 120)
        val media = pixels.mapIndexed { index, (width, height) ->
            val bitmap = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888).also {
                it.eraseColor(listOf(Color(0xff3b6a62), Color(0xff85b5cf), Color(0xffd7aa78))[index].toArgb())
                val paint = android.graphics.Paint().apply { color = Color(0xffffe6a0).toArgb() }
                android.graphics.Canvas(it).drawCircle(width * .56f, height * .52f, minOf(width, height) * .24f, paint)
            }.asImageBitmap()
            TimelineMedia("photo-$index", "写真 ${index + 1}", TimelineMediaKind.Image, localImage = bitmap,
                imageAspectRatio = width.toFloat() / height)
        }
        val home = AndroidScreen.Home(emptyList())
        var screen by mutableStateOf<AndroidScreen>(home)
        ui.setContent {
            AndroidScreens(screen, false, true, language = "ja", dispatch = {},
                interaction = AndroidInteractionSettings(reducedMotion = true)) { item, modifier ->
                Image(media.first { it.key == item.id }.localImage!!, item.label, modifier, contentScale = ContentScale.Crop)
            }
        }
        fun frameSize(tag: String) = ui.onNodeWithTag(tag, useUnmergedTree = true).getUnclippedBoundsInRoot().let {
            (it.right - it.left) to (it.bottom - it.top)
        }
        for ((name, photos) in listOf("portrait" to media.take(1), "landscape" to media.subList(1, 2), "three" to media)) {
            ui.runOnIdle {
                screen = AndroidScreen.NewPost(InputState("展示会の写真です"), emptyList(), false,
                    attached = photos.map { RecentPhoto(it.key, it.name, aspectRatio = it.imageAspectRatio) })
            }
            val draftFrame = frameSize("draft-photo-grid")
            capture("activitypub-draft-photo-$name")
            ui.runOnIdle {
                screen = AndroidScreen.Post(TimelineItem("posted", "はる", "展示会の写真です", "",
                    media = photos, postAuthor = obj("id" to "haru")), emptyList(), InputState())
            }
            assertEquals(name, frameSize("apub-image-grid"), draftFrame)
            capture("activitypub-posted-photo-$name")
        }
    }

    private fun assertMatchingActionSurfaces() {
        val surface = ui.onNodeWithTag("post-tools-surface").getUnclippedBoundsInRoot()
        val buttons = ui.onNodeWithTag("post-tools").assertHeightIsAtLeast(48.dp).getUnclippedBoundsInRoot()
        val button = ui.onNodeWithText("投稿")
        val post = button.getUnclippedBoundsInRoot()
        assertEquals(post.top, surface.top)
        assertEquals(post.bottom, surface.bottom)
        val target = button.fetchSemanticsNode().touchBoundsInRoot
        check(target.height >= with(ui.density) { 48.dp.toPx() })
        assertEquals((buttons.top + buttons.bottom) / 2, (post.top + post.bottom) / 2)
    }

    private fun capture(name: String, menu: Boolean = false, imeHeight: Int = 0, dark: Boolean = false) {
        ui.runOnIdle {
            val view = ui.activity.findViewById<View>(android.R.id.content)
            val bitmap = Bitmap.createBitmap(view.width, view.height, Bitmap.Config.ARGB_8888)
            try {
                val canvas = android.graphics.Canvas(bitmap)
                view.draw(canvas)
                if (imeHeight > 0) {
                    val paint = android.graphics.Paint().apply {
                        color = (if (dark) Color(0xff242424) else Color(0xffe8e8e8)).toArgb()
                    }
                    canvas.drawRect(0f, (view.height - imeHeight).toFloat(), view.width.toFloat(), view.height.toFloat(), paint)
                }
                if (menu) {
                    val popup = WindowInspector.getGlobalWindowViews().last { it.javaClass.simpleName == "PopupLayout" }
                    val offset = IntArray(2)
                    popup.getLocationOnScreen(offset)
                    canvas.translate(offset[0].toFloat(), offset[1].toFloat())
                    popup.draw(canvas)
                }
                val directory = File("build/reports/android-ui").apply { mkdirs() }
                directory.resolve("$name.png").outputStream().use { check(bitmap.compress(Bitmap.CompressFormat.PNG, 100, it)) }
            } finally {
                bitmap.recycle()
            }
        }
    }
}
