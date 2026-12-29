package zoo.android

import android.graphics.Bitmap
import android.graphics.Canvas
import android.view.View
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.WindowManager
import android.view.inspector.WindowInspector
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import androidx.compose.ui.unit.dp
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import java.io.File
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import zoo.Platform
import zoo.Repository
import zoo.Session
import zoo.android.phone.AndroidPhoneHost
import zoo.android.ui.*
import zoo.obj
import zoo.present
import zoo.text

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "ja-rJP-w400dp-h900dp-xhdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class ChannelSettingsCaptureTest {
    @get:Rule val ui = createEmptyComposeRule()

    private val panel = hasTestTag("channel-quick-panel")
    private fun header() = ui.onNode(hasText("試作展示室") and hasClickAction() and !hasAnyAncestor(panel))
    private fun panelAction(text: String) = ui.onNode(hasText(text) and hasAnyAncestor(panel))

    private fun assertPanelActionsAligned(stacked: Boolean) {
        val add = panelAction("メンバーを追加").getUnclippedBoundsInRoot()
        val call = panelAction("通話を開始").getUnclippedBoundsInRoot()
        val panelBounds = ui.onNode(panel).getUnclippedBoundsInRoot()
        assertEquals(add.right - add.left, call.right - call.left)
        assertEquals(add.left - panelBounds.left, panelBounds.right - call.right)
        if (stacked) {
            assertEquals(add.left, call.left)
            assertTrue(add.bottom < call.top)
        } else {
            assertEquals(add.top, call.top)
            assertTrue(add.right < call.left)
        }
    }

    private fun popup() = WindowInspector.getGlobalWindowViews().single {
        (it.layoutParams as? WindowManager.LayoutParams)?.type == WindowManager.LayoutParams.TYPE_APPLICATION_SUB_PANEL
    }

    @Test fun oneTapOpensPanelAndBackAndOutsideTapDismissIt() = withChannel { fixture ->
        for (dark in listOf(false, true)) {
            ui.runOnIdle { fixture.dark = dark }
            val row = ui.onNodeWithTag("timeline-entry-sample-10")
            val composer = ui.onNode(hasSetTextAction())
            val rowBounds = row.assertIsDisplayed().getUnclippedBoundsInRoot()
            val composerBounds = composer.getUnclippedBoundsInRoot()
            capture(fixture.activity, "channel-conversation-${theme(dark)}")
            header().performTouchInput { click() }
            ui.onNode(panel).assertIsDisplayed()
            ui.onNode(isPopup()).assertExists()
            assertEquals(rowBounds, row.getUnclippedBoundsInRoot())
            assertEquals(composerBounds, composer.getUnclippedBoundsInRoot())
            ui.onNode(panel).assert(SemanticsMatcher.expectValue(SemanticsProperties.PaneTitle, "チャンネルメニュー"))
            assertEquals("チャンネルメニューを閉じる", header().fetchSemanticsNode().config[SemanticsActions.OnClick].label)
            panelAction("メンバーを追加").assertIsDisplayed()
            assertPanelActionsAligned(stacked = false)
            panelAction("メンション").assertIsDisplayed()
            capture(fixture.activity, "channel-quick-panel-${theme(dark)}")

            // Material のポップアップは別ウィンドウで戻ると外側タップを受け取る。
            ui.runOnIdle {
                val window = popup()
                if (dark) {
                    window.dispatchKeyEvent(KeyEvent(KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_BACK))
                    window.dispatchKeyEvent(KeyEvent(KeyEvent.ACTION_UP, KeyEvent.KEYCODE_BACK))
                } else {
                    val outside = MotionEvent.obtain(0, 0, MotionEvent.ACTION_OUTSIDE, -1f, -1f, 0)
                    try { window.dispatchTouchEvent(outside) } finally { outside.recycle() }
                }
            }
            ui.onNode(panel).assertDoesNotExist()
            ui.runOnIdle { assertEquals(0, fixture.parentBacks) }
            composer.assertIsNotFocused()
            assertEquals(rowBounds, row.getUnclippedBoundsInRoot())
            assertEquals(composerBounds, composer.getUnclippedBoundsInRoot())
            assertNull(fixture.state.overlay)
        }

        header().performClick()
        panelAction("通知").performClick()
        ui.onNodeWithText("すべての投稿").assertIsDisplayed()
        assertEquals("channel-notifications", fixture.state.overlay)
        assertIs<AndroidScreen.Conversation>(fixture.preview())
        ui.onNodeWithContentDescription("戻る").performClick()
        assertNull(fixture.state.overlay)
        header().performClick()
        panelAction("メンバー").performClick()
        assertEquals("members", fixture.state.overlay)
        assertNull(fixture.state.channelWindow.memberReturnOverlay)
        assertIs<AndroidScreen.Conversation>(fixture.preview())
    }

    @Test fun settingsActionsFollowChannelPermissions() = withChannel { fixture ->
        for (dark in listOf(false, true)) {
            ui.runOnIdle { fixture.dark = dark }
            for (access in Access.entries) {
                ui.runOnIdle { fixture.access = access }
                header().performClick()
                if (access == Access.Manager) panelAction("メンバーを追加").assertIsDisplayed()
                else panelAction("メンバーを追加").assertDoesNotExist()
                if (access == Access.Archived) panelAction("通知").assertDoesNotExist()
                panelAction("設定と詳細").performClick()
                assertEquals("channel-settings", fixture.state.overlay)
                ui.onNode(panel).assertDoesNotExist()
                ui.onNodeWithText("チャンネルの管理").assertIsDisplayed()
                val groups = fixture.settings().groups
                val expected = buildList {
                    if (access == Access.Manager) add(listOf("channel-info", "members", "add-member"))
                    else add(listOf("channel-info", "members"))
                    if (access != Access.Archived) add(listOf("channel-notification-settings", "pin"))
                    add(when (access) {
                        Access.Manager -> listOf("leave", "archive")
                        Access.Member -> listOf("leave")
                        Access.Archived -> listOf("unarchive")
                    })
                }
                assertEquals(expected, groups.map { group -> group.entries.map { it.id } })
                ui.onNodeWithText("メンバー一覧").assertIsDisplayed()
                capture(fixture.activity, "channel-settings-${access.name.lowercase()}-${theme(dark)}")

                val entries = fixture.settings().groups.flatMap { it.entries }.associateBy { it.id }
                assertEquals(access == Access.Manager, "add-member" in entries)
                assertEquals(access != Access.Archived, "pin" in entries)
                assertEquals(access != Access.Archived, "leave" in entries)
                assertEquals(access == Access.Manager, "archive" in entries)
                assertEquals(access == Access.Archived, "unarchive" in entries)
                if (access == Access.Manager) {
                    assertTrue(assertIs<SettingsEntry.Confirmation>(entries["archive"]).destructive)
                }
                if (access == Access.Archived) assertFalse(assertIs<SettingsEntry.Confirmation>(entries["unarchive"]).destructive)
                val reference = ui.onNodeWithText("メンバー一覧").getUnclippedBoundsInRoot()
                fun checkRow(label: String) {
                    val row = ui.onNodeWithText(label).assertHasClickAction()
                    val bounds = row.getUnclippedBoundsInRoot()
                    assertEquals(reference.left, bounds.left)
                    assertEquals(reference.right, bounds.right)
                    assertTrue(bounds.bottom - bounds.top >= 48.dp)
                    row.performScrollTo().performTouchInput { click(centerRight - androidx.compose.ui.geometry.Offset(8f, 0f)) }
                }
                if (access != Access.Archived) {
                    checkRow("退出")
                    ui.runOnIdle {
                        assertEquals(fixture.channel.text("id") to null, fixture.state.channelWindow.leaveTarget)
                        fixture.state.channelWindow.leaveTarget = null
                    }
                }
                if (access != Access.Member) {
                    val archived = access == Access.Archived
                    checkRow(if (archived) "アーカイブを解除" else "アーカイブ")
                    ui.runOnIdle {
                        assertEquals(if (archived) "unarchive" else "archive", fixture.state.overlay)
                        fixture.state.overlay = "channel-settings"
                    }
                }
                if (access != Access.Archived) {
                    checkRow("通知")
                    ui.onNodeWithText("すべての投稿").assertIsDisplayed()
                    assertEquals("channel-notification-settings", fixture.state.overlay)
                    assertFalse(assertIs<AndroidScreen.ChannelSettings>(fixture.preview()).notificationsOnly)
                    if (access == Access.Manager) {
                        kotlinx.coroutines.runBlocking { fixture.gesture.progress.snapTo(.75f) }
                        capture(fixture.activity, "channel-notification-back-${theme(dark)}")
                        kotlinx.coroutines.runBlocking { fixture.gesture.progress.snapTo(0f) }
                    }
                    ui.onNodeWithContentDescription("戻る").performClick()
                    assertEquals("channel-settings", fixture.state.overlay)
                }
                checkRow("チャンネル情報")
                assertFalse(assertIs<AndroidScreen.ChannelSettings>(fixture.preview()).notificationsOnly)
                ui.onNodeWithText("展示用の試作品と進捗").assertIsDisplayed()
                ui.onNodeWithText("試作品の写真や改善案を共有します。").assertIsDisplayed()
                if (access == Access.Manager) {
                    ui.onNodeWithText("保存").assertIsDisplayed()
                    ui.onNodeWithContentDescription("チャンネル名").assert(hasSetTextAction())
                } else {
                    ui.onNodeWithText("保存").assertDoesNotExist()
                    ui.onAllNodes(hasSetTextAction()).assertCountEquals(0)
                    ui.onNodeWithText("公開チャンネル").assertIsDisplayed()
                    if (access == Access.Archived) ui.onNodeWithText("アーカイブ済み").assertIsDisplayed()
                }
                capture(fixture.activity, "channel-info-${access.name.lowercase()}-${theme(dark)}")
                if (access == Access.Manager) {
                    ui.onNodeWithContentDescription("チャンネル名").performTextReplacement("展示室")
                    assertEquals("展示室", fixture.state.channelWindow.channelName)
                    ui.onNodeWithText("非公開").performClick().assertIsOn()
                }
                ui.onNodeWithContentDescription("戻る").performClick()
                assertEquals("channel-settings", fixture.state.overlay)
                checkRow("メンバー一覧")
                ui.runOnIdle {
                    assertEquals("members", fixture.state.overlay)
                    assertEquals("channel-settings", fixture.state.channelWindow.memberReturnOverlay)
                    assertIs<AndroidScreen.ChannelSettings>(fixture.preview())
                    fixture.state.overlay = fixture.state.channelWindow.memberReturnOverlay
                }
                ui.onNodeWithContentDescription("戻る").performClick()
                header().assertIsDisplayed()
                ui.onNode(panel).assertDoesNotExist()
            }
        }
    }

    @Test fun focusedDraftAndIndependentCallSurvivePanelInteraction() = withChannel { fixture ->
        val composer = ui.onNode(hasSetTextAction())
        composer.performClick().performTextInput("明日の準備")
        ui.onNodeWithContentDescription("通話を開始").performTouchInput { click() }
        ui.onNode(panel).assertDoesNotExist()
        header().performTouchInput { click() }
        ui.onNode(panel).assertIsDisplayed()
        composer.assertIsFocused().assertTextContains("明日の準備")
        // 閉じきる前に同じ名前を押しても、本文も入力のフォーカスも動かさない。
        val panelTop = ui.onNode(panel).getUnclippedBoundsInRoot().top
        val row = ui.onNodeWithTag("timeline-entry-sample-10")
        val before = row.getUnclippedBoundsInRoot()
        ui.mainClock.autoAdvance = false
        try {
            panelAction("試作展示室").performClick()
            ui.mainClock.advanceTimeBy(64)
            assertEquals(before, row.getUnclippedBoundsInRoot())
            panelAction("試作展示室").performClick()
        } finally {
            ui.mainClock.autoAdvance = true
        }
        assertEquals(panelTop, ui.onNode(panel).getUnclippedBoundsInRoot().top)
        assertEquals(before, row.getUnclippedBoundsInRoot())
        composer.assertIsFocused().assertTextContains("明日の準備")
        panelAction("試作展示室").performClick()
        ui.onNode(panel).assertDoesNotExist()
        composer.assertIsFocused().assertTextContains("明日の準備")
        header().performTouchInput { click() }
        panelAction("通話を開始").performTouchInput { click() }
        ui.onNode(panel).assertDoesNotExist()
        composer.assertIsFocused().assertTextContains("明日の準備")
        ui.runOnIdle { assertEquals(2, fixture.callStarts) }
    }

    @Test
    @Config(qualifiers = "ja-rJP-w320dp-h640dp-xhdpi")
    fun panelAndSettingsScrollAt320DpWith180PercentText() = withChannel(fontScale = 1.8f, reducedMotion = true) { fixture ->
        assertEquals(1.8f, fixture.activity.resources.configuration.fontScale)
        ui.runOnIdle { fixture.dark = true }
        val hintLayouts = mutableListOf<androidx.compose.ui.text.TextLayoutResult>()
        ui.onNodeWithText("メッセージを送信", useUnmergedTree = true)
            .performSemanticsAction(SemanticsActions.GetTextLayoutResult) { it(hintLayouts) }
        assertEquals(1, hintLayouts.single().lineCount)
        header().performClick()
        assertPanelActionsAligned(stacked = true)
        val settings = panelAction("設定と詳細")
        settings.performScrollTo().assertIsDisplayed()
        val bounds = settings.getUnclippedBoundsInRoot()
        assertTrue(bounds.bottom - bounds.top >= 48.dp)
        capture(fixture.activity, "channel-quick-panel-320-large-dark")
        settings.performClick()
        ui.onNodeWithText("アーカイブ").performScrollTo().assertIsDisplayed()
        capture(fixture.activity, "channel-settings-320-large-dark")
        ui.runOnIdle { fixture.level = "mute" }
        val value = "メンション以外を通知しない"
        for (dark in listOf(true, false)) {
            ui.runOnIdle { fixture.dark = dark }
            ui.onNode(hasText("通知") and hasText(value)).assertHasClickAction().performScrollTo().assertIsDisplayed()
            val layouts = mutableListOf<androidx.compose.ui.text.TextLayoutResult>()
            ui.onNodeWithText(value, useUnmergedTree = true)
                .performSemanticsAction(SemanticsActions.GetTextLayoutResult) { it(layouts) }
            val layout = layouts.single()
            assertTrue(layout.lineCount > 1)
            assertFalse(layout.hasVisualOverflow)
            assertFalse((0 until layout.lineCount).any(layout::isLineEllipsized))
            capture(fixture.activity, "channel-notification-320-large-${theme(dark)}")
        }
        ui.runOnIdle { fixture.encrypted = true }
        ui.onNodeWithText("チャンネル情報").performScrollTo().performClick()
        ui.onNodeWithText("暗号化チャンネル").performScrollTo().assertIsDisplayed()
        ui.onNodeWithText("非公開").assertDoesNotExist()
        ui.onNodeWithText("保存").performScrollTo().assertIsDisplayed()
    }

    @Test
    @Config(qualifiers = "ja-rJP-w600dp-h960dp-xhdpi")
    fun panelAndSettingsFit600Dp() = withChannel { fixture ->
        header().performClick()
        assertPanelActionsAligned(stacked = false)
        val settings = panelAction("設定と詳細")
        settings.assertIsDisplayed()
        val bounds = ui.onNode(panel).getUnclippedBoundsInRoot()
        assertTrue(bounds.right - bounds.left <= 600.dp)
        capture(fixture.activity, "channel-quick-panel-600-light")
        settings.performClick()
        ui.onNodeWithText("メンバー一覧").assertIsDisplayed()
        capture(fixture.activity, "channel-settings-600-light")
    }

    @Test fun publicJoinRowAlignsWithOtherChannelActions() = withChannel { fixture ->
        ui.runOnIdle {
            fixture.member = false
            fixture.state.overlay = "channel-settings"
        }
        val join = ui.onNodeWithText("参加")
        val members = ui.onNodeWithText("メンバー一覧")
        join.assertHasClickAction().assertIsDisplayed()
        val joinBounds = join.getUnclippedBoundsInRoot()
        val membersBounds = members.getUnclippedBoundsInRoot()
        assertEquals(membersBounds.bottom - membersBounds.top, joinBounds.bottom - joinBounds.top)
        assertEquals(
            ui.onNodeWithText("メンバー一覧", useUnmergedTree = true).getUnclippedBoundsInRoot().left,
            ui.onNodeWithText("参加", useUnmergedTree = true).getUnclippedBoundsInRoot().left,
        )
    }

    private enum class Access { Manager, Member, Archived }

    private class Fixture(val activity: ComponentActivity, val state: ConnectedScreenState) {
        var access by mutableStateOf(Access.Manager)
        var member by mutableStateOf(true)
        var dark by mutableStateOf(false)
        var encrypted by mutableStateOf(false)
        var level by mutableStateOf("mentions")
        var draft by mutableStateOf("")
        var callStarts = 0
        var parentBacks = 0
        private val messages = listOf(
            "展示台の位置を測りました。",
            "試作品は棚の右側に置いてあります。",
            "案内カードの見本ができました。",
            "照明を当てる角度を少し変えてみます。",
            "写真を比較しました。右側の配置で進めましょう。",
            "試作品の配置を更新しました。次回は色の見え方を比べましょう。",
            "入口にも案内カードを置けそうです。",
            "床に印を付けて通路の幅を測りました。",
            "奥の棚に小さい作品を並べてみました。",
            "窓からの光が当たる場所をメモしました。",
            "明日は照明の角度を試しましょう。",
        ).mapIndexed { index, body ->
            TimelineItem("sample-$index", if (index % 2 == 0) "はる" else "あおい",
                body, "10:${10 + index}", authorId = "sample-user-${index % 2}")
        }
        val channel get() = obj(
            "id" to "sample-${access.name}",
            "channel_name" to "試作展示室",
            "is_dm" to false,
            "encrypted" to encrypted,
            "is_private" to encrypted,
            "created_user_id" to if (access == Access.Member) "other" else "me",
            "topic" to "展示用の試作品と進捗",
            "description" to "試作品の写真や改善案を共有します。",
            "archive_at" to if (access == Access.Archived) "2026-01-01T00:00:00Z" else null,
        )
        val count = "8 人"
        val gesture = BackGesture()
        fun preview() = channelBackPreview(state.overlay, state.channelWindow.memberReturnOverlay, { settings(false) }, ::conversation)
        fun settings(notificationsOnly: Boolean = state.overlay in setOf("channel-notifications", "channel-notification-settings")) = AndroidScreen.ChannelSettings(channel.text("channel_name"),
            state.channelWindow.channelSettings(channel, member, encrypted, level, emptyList(), emptyMap(), count,
                notificationsOnly = notificationsOnly),
            channel.text("id"), notificationsOnly = notificationsOnly)
        fun conversation() = AndroidScreen.Conversation(channel.text("id"), channel.text("channel_name"), channel.text("description"),
            messages,
            InputState(text = draft), canCall = !channel.present("archive_at"),
            channelDetails = state.channelWindow.channelHeaderDetails(channel, true, encrypted, level, count))
    }

    private fun withChannel(fontScale: Float = 1f, reducedMotion: Boolean = false, test: (Fixture) -> Unit) {
        RuntimeEnvironment.setFontScale(fontScale)
        val controller = Robolectric.buildActivity(ComponentActivity::class.java)
        controller.get().setTheme(android.R.style.Theme_Material_Light_NoActionBar)
        val activity = controller.setup().get()
        val http = HttpClient(MockEngine { error("The channel fixture must use local data") })
        val scope = CoroutineScope(SupervisorJob())
        val config = zoo.Config("https://zoo.test", "/api/shapes", "me", false)
        val platform = testAndroidPlatform(activity, http, config)
        platform.online(false)
        val transport = object : Platform by platform {
            override suspend fun headers() = emptyMap<String, String>()
        }
        val session = Session(Repository(config, transport, http, scope, synchronize = false), scope, platform.env)
        val phone = AndroidPhoneHost(activity, session, http) {}
        val state = ConnectedScreenState(session, platform, phone.controller)
        val fixture = Fixture(activity, state)
        try {
            activity.setContent {
                SessionTranslation(session) {
                    BackHandler { fixture.parentBacks++ }
                    val screen = when (state.overlay) {
                        "channel-settings", "channel-notifications", "channel-notification-settings", "archive", "unarchive" -> fixture.settings()
                        "channel-info" -> state.channelWindow.channelInformation(fixture.channel, fixture.channel.text("channel_name"), fixture.encrypted, true)
                        "members" -> AndroidScreen.Directory("メンバー", "", emptyList())
                        else -> fixture.conversation()
                    }
                    key(fixture.access, fixture.dark) {
                        AndroidScreens(screen, fixture.dark, true, language = "ja", backGesture = fixture.gesture,
                            interaction = AndroidInteractionSettings(reducedMotion = reducedMotion),
                            backPreview = fixture::preview, dispatch = { action ->
                            when (action) {
                                AndroidUiAction.Back -> state.overlay = settingsParent(state.overlay)
                                AndroidUiAction.StartCall -> fixture.callStarts++
                                is AndroidUiAction.TextChanged -> fixture.draft = action.text
                                else -> state.dispatch(action, screen, fixture.channel, emptyList(), null, null) {}
                            }
                        }) { _, _ -> }
                    }
                }
            }
            test(fixture)
        } finally {
            state.close()
            phone.close()
            scope.cancel()
            session.close()
            platform.close()
            controller.pause().stop().destroy()
        }
    }

    private fun theme(dark: Boolean) = if (dark) "dark" else "light"

    private fun capture(activity: ComponentActivity, name: String) = ui.runOnIdle {
        val root = activity.findViewById<View>(android.R.id.content)
        val bitmap = Bitmap.createBitmap(root.width, root.height, Bitmap.Config.ARGB_8888)
        try {
            val canvas = Canvas(bitmap)
            root.draw(canvas)
            if (name.startsWith("channel-quick-panel-")) {
                val window = popup()
                val params = window.layoutParams as WindowManager.LayoutParams
                canvas.translate(params.x.toFloat(), params.y.toFloat())
                window.draw(canvas)
            }
            val directory = File(System.getProperty("zoo.uiScreenshotDir") ?: "build/reports/ui").apply { mkdirs() }
            directory.resolve("$name.png").outputStream().use {
                check(bitmap.compress(Bitmap.CompressFormat.PNG, 100, it))
            }
        } finally {
            bitmap.recycle()
        }
    }
}
