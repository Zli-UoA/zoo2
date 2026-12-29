package zoo.android.ui

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Paint
import android.view.MotionEvent
import android.view.View
import androidx.activity.BackEventCompat
import androidx.activity.ComponentDialog
import androidx.activity.ComponentActivity
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.width
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.unit.dp
import androidx.compose.foundation.layout.*
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.sp
import java.io.File
import kotlin.time.Duration.Companion.seconds
import kotlin.time.TestTimeSource
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import zoo.phone.CallPeerStats
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import org.robolectric.shadows.ShadowDialog
import zoo.GlobalSearchType
import zoo.NotificationKeyword

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "ja-rJP-w360dp-h760dp-xhdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class AndroidSamplesTest {
    @get:Rule val ui = createAndroidComposeRule<ComponentActivity>()

    @Test
    fun onlyVisibleMissingBadgesRequestContextAndSyncedChangesReplaceThem() {
        val ready = InboxItem("notice", listOf(InboxActor("alice", "Alice")), "リアクション", null,
            "12:00", false, reactions = listOf(InboxReactionEmoji("🎉")))
        var item by mutableStateOf(ready)
        var foreground by mutableStateOf(true)
        val requests = mutableListOf<String>()
        ui.setContent {
            AndroidScreens(AndroidScreen.Notifications(listOf(item)), dark = false, foreground = foreground,
                dispatch = {}, loadNotificationReactions = { requests.add(it.id) }, photo = { _, _ -> })
        }
        ui.onNodeWithText("🎉").assertIsDisplayed()
        ui.runOnIdle {
            assertEquals(emptyList<String>(), requests)
            foreground = false
            item = ready.copy(reactions = emptyList(), reactionContext = InboxReactionContext("notice", "alice", zoo.obj()))
        }
        ui.onNodeWithText("🎉").assertDoesNotExist()
        ui.runOnIdle {
            assertEquals(emptyList<String>(), requests)
            foreground = true
        }
        ui.runOnIdle {
            assertEquals(listOf("notice"), requests)
            item = ready.copy(reactions = listOf(InboxReactionEmoji("⭐")))
        }
        ui.onNodeWithText("⭐").assertIsDisplayed()
        ui.runOnIdle { item = ready.copy(reactions = emptyList()) }
        ui.onNodeWithText("⭐").assertDoesNotExist()
        ui.runOnIdle { assertEquals(listOf("notice"), requests) }
    }

    @Test
    fun startupWithoutSavedLoginShowsConnectionSetupWithoutTabs() {
        var opened = false
        ui.setContent {
            StartupNavigation(null, false, "ja", onSelect = {}, label = { key, _ -> key }) { colors ->
                LoginRequiredPage(colors) {
                    TextAction("接続先を設定", colors, icon = UiIcon.Settings) { opened = true }
                }
            }
        }
        ui.onNodeWithText("ログイン").assertIsDisplayed()
        ui.onNode(SemanticsMatcher.expectValue(SemanticsProperties.Role, Role.Tab)).assertDoesNotExist()
        ui.onNodeWithText("接続先を設定").assertIsDisplayed().performClick()
        ui.runOnIdle { assertEquals(true, opened) }
    }

    @Test
    fun startupNavigationDoesNotBlockTabsDuringRestoration() {
        var page by mutableStateOf(TopPage.Home)
        ui.setContent {
            StartupNavigation(page, false, "ja", onSelect = { page = it }, label = { key, _ -> key }) { colors ->
                if (page == TopPage.Home) HomePage(
                    AndroidScreen.Home(listOf(TimelineItem("cached", "みずき", "前回の投稿", ""))),
                    colors, dispatch = {},
                )
            }
        }
        val tab = SemanticsMatcher.expectValue(SemanticsProperties.Role, Role.Tab)
        ui.onNodeWithText("前回の投稿").assertIsDisplayed()
        ui.onNode(tab and hasContentDescription("チャンネル")).performClick().assertIsSelected()
        ui.onNodeWithText("自動ログインを中止").assertDoesNotExist()
        ui.onNode(tab and hasContentDescription("通知")).performClick().assertIsSelected()
        ui.onNode(tab and hasContentDescription("ホーム")).performClick().assertIsSelected()
        ui.onNodeWithText("前回の投稿").assertIsDisplayed()
    }

    @Test
    fun notificationBadgeStopsObservingWhileBottomNavigationIsHidden() {
        val unread = kotlinx.coroutines.flow.MutableStateFlow(3)
        var page by mutableStateOf<TopPage?>(TopPage.Home)
        ui.setContent {
            CompositionLocalProvider(LocalUnreadNotificationCount provides { unread.collectAsState().value }) {
                AndroidShell(page, false, {}) {}
            }
        }
        ui.onNodeWithContentDescription("未読通知 3 件").assertIsDisplayed()
        ui.runOnIdle { page = null }
        ui.runOnIdle {
            assertEquals(0, unread.subscriptionCount.value)
            unread.value = 5
            page = TopPage.Home
        }
        ui.onNodeWithContentDescription("未読通知 5 件").assertIsDisplayed()
    }

    @Test
    @Config(qualifiers = "ja-rJP-w320dp-h640dp-xhdpi")
    fun bottomNavigationNotificationBadge() = captureNotificationBadge("bottom")

    @Test
    @Config(qualifiers = "ja-rJP-w600dp-h760dp-xhdpi")
    fun railNavigationNotificationBadge() = captureNotificationBadge("rail")

    @Test
    @Config(qualifiers = "ja-rJP-w640dp-h300dp-xhdpi")
    fun shortNavigationRailScrollsToTheLastDestination() {
        var selected by mutableStateOf(TopPage.Home)
        ui.setContent { AndroidShell(selected, false, { selected = it }) {} }
        val settings = ui.onNode(hasContentDescription("設定") and hasAnyAncestor(hasTestTag("navigation-rail")))
        settings.performScrollTo().assertIsDisplayed().performClick().assertIsSelected()
    }

    @Test
    @Config(qualifiers = "ja-rJP-w320dp-h640dp-xhdpi")
    fun bottomNavigationUsesTheShellInsetsOnce() {
        ui.setContent { AndroidShell(TopPage.Home, false, {}) {} }
        val content = ui.activity.findViewById<View>(android.R.id.content)
        ui.runOnIdle {
            content.dispatchApplyWindowInsets(android.view.WindowInsets.Builder()
                .setInsets(android.view.WindowInsets.Type.navigationBars(), android.graphics.Insets.of(16, 0, 0, 48))
                .build())
        }
        val bar = ui.onNodeWithTag("navigation-bar").fetchSemanticsNode().boundsInRoot
        assertEquals(16f, bar.left)
        assertEquals(content.height - 48f, bar.bottom)
    }

    private fun captureNotificationBadge(layout: String) {
        var count by mutableStateOf(0)
        var dark by mutableStateOf(false)
        var largeText by mutableStateOf(false)
        val home = AndroidScreen.Home(listOf(TimelineItem("post", "みずき", "今日の予定を共有しました。", "11:00")), timeline = "home")
        ui.setContent {
            val density = LocalDensity.current
            CompositionLocalProvider(
                LocalUnreadNotificationCount provides { count },
                LocalDensity provides if (largeText) androidx.compose.ui.unit.Density(density.density, 1.8f) else density,
            ) {
                AndroidShell(TopPage.Home, dark, {}) { colors -> HomePage(home, colors, dispatch = {}) }
            }
        }
        if (layout == "rail") ui.onNodeWithTag("navigation-rail").assertIsDisplayed()
        else ui.onNodeWithTag("navigation-rail").assertDoesNotExist()
        for (night in listOf(false, true)) {
            ui.runOnIdle { dark = night }
            for ((unread, text) in listOf(3 to "3", 99 to "99", 100 to "99+", 0 to "")) {
                ui.runOnIdle { count = unread }
                val tab = ui.onNodeWithContentDescription("通知").assertHasClickAction()
                if (unread == 0) {
                    tab.assertContentDescriptionEquals("通知")
                    ui.onNodeWithText("99+", useUnmergedTree = true).assertDoesNotExist()
                } else {
                    tab.assertContentDescriptionEquals("通知", "未読通知 $unread 件")
                    ui.onNodeWithText(text, useUnmergedTree = true).assertIsDisplayed()
                }
                if (unread != 99) capture("navigation-$layout-$unread-${if (night) "dark" else "light"}")
            }
        }
        if (layout == "bottom") {
            ui.runOnIdle { largeText = true; count = 100 }
            capture("navigation-bottom-100-large-dark")
        }
    }

    @Test
    @Config(qualifiers = "ja-rJP-w320dp-h640dp-xhdpi")
    fun captureExpressiveNavigationAt320dp() = captureExpressiveNavigation(320)

    @Test
    @Config(qualifiers = "ja-rJP-w411dp-h891dp-xhdpi")
    fun captureExpressiveNavigationAt411dp() = captureExpressiveNavigation(411)

    @Test
    @Config(qualifiers = "ja-rJP-w840dp-h760dp-xhdpi")
    fun captureExpressiveNavigationAt840dp() = captureExpressiveNavigation(840)

    private fun captureExpressiveNavigation(width: Int) {
        val wide = width == 840
        val post = TimelineItem("post", "みずき", "明日の展示に向けて準備中です。", "11:00")
        val channels = AndroidScreen.Channels(listOf(ChannelSection("参加中", listOf(
            ChannelItem("design", "展示の準備"), ChannelItem("general", "全体連絡"),
        ))))
        val screens = mapOf(
            TopPage.Home to AndroidScreen.Home(listOf(post), timeline = "home"),
            TopPage.Channels to channels,
            TopPage.Search to AndroidScreen.Search(SearchScreenState("", "", GlobalSearchType.All)),
            TopPage.Notifications to AndroidScreen.Notifications(listOf(
                InboxItem("notice", listOf(InboxActor("mizu", "みずき")), "リアクション", post.body, "11:00", false),
            )),
            TopPage.Bubble to AndroidScreen.Bubble(listOf(post), InputState(live = true), listOf("みずき", "はる")),
            TopPage.Settings to AndroidScreen.Settings(sampleSettings()),
        )
        var screen by mutableStateOf(screens.getValue(TopPage.Home))
        var dark by mutableStateOf(false)
        ui.setContent {
            CompositionLocalProvider(LocalUnreadNotificationCount provides { 3 }) {
                AndroidScreens(screen, dark, true, dispatch = { action ->
                    when (action) {
                        is AndroidUiAction.Navigate -> screen = screens.getValue(action.page)
                        is AndroidUiAction.OpenChannel -> screen = AndroidScreen.Conversation(
                            action.id, "展示の準備", "", listOf(post), InputState(),
                        )
                        else -> Unit
                    }
                }, sidebar = channels.takeIf { wide }) { _, _ -> }
            }
        }
        assertEquals(1f, ui.density.fontScale)
        val nav = hasTestTag(if (wide) "navigation-rail" else "navigation-bar")
        val tab = hasAnyAncestor(nav) and SemanticsMatcher.expectValue(SemanticsProperties.Role, Role.Tab)
        val tabs = ui.onAllNodes(tab).assertCountEquals(6).fetchSemanticsNodes()
        if (!wide) {
            val bounds = tabs.map { it.boundsInRoot }
            assertEquals(1, bounds.map { it.width }.distinct().size)
            for (rect in bounds) {
                check(rect.width >= 96 && rect.height >= 96) { "48dp 未満のタブ: $rect" }
            }
        }
        for ((night, theme) in listOf(false to "light", true to "dark")) {
            ui.runOnIdle { dark = night }
            for (page in TopPage.entries) {
                val label = if (wide) hasText(page.title) else hasContentDescription(page.title)
                ui.onNode(tab and label).assertIsDisplayed().performClick().assertIsSelected()
                if (!wide) {
                    ui.onNodeWithTag("navigation-label-${page.name}", useUnmergedTree = true)
                        .assertTextEquals(page.title).assertIsDisplayed()
                } else if (page == TopPage.Home) {
                    ui.onNode(hasAnyAncestor(nav) and hasText("新しい投稿")).assertDoesNotExist()
                    ui.onNodeWithContentDescription("新しい投稿").assertHasClickAction().assertIsDisplayed()
                }
                capture("expressive-nav-$width-${page.name.lowercase()}-$theme")
                if (page == TopPage.Channels && wide) {
                    ui.onNodeWithText("展示の準備").performClick()
                    ui.onNodeWithTag("channel-list-pane").assertIsDisplayed()
                    ui.onNodeWithText(post.body).assertIsDisplayed()
                    ui.onNode(tab and label).assertIsSelected()
                    capture("expressive-nav-$width-conversation-$theme")
                    val toggle = ui.onNodeWithTag("navigation-rail-toggle")
                    val status = SemanticsProperties.StateDescription
                    toggle.assertContentDescriptionEquals("ナビゲーションを閉じる")
                        .assert(SemanticsMatcher.expectValue(status, "展開済み")).performClick()
                    toggle.assertContentDescriptionEquals("ナビゲーションを開く")
                        .assert(SemanticsMatcher.expectValue(status, "折りたたみ済み"))
                    TopPage.entries.forEach { ui.onNode(tab and hasContentDescription(it.title)).assertIsDisplayed() }
                    ui.onNode(tab and hasContentDescription("通知")).assertContentDescriptionEquals("通知", "未読通知 3 件")
                    ui.onNodeWithTag("channel-list-pane").assertIsDisplayed()
                    ui.onNode(tab and hasContentDescription(page.title)).assertIsSelected()
                    ui.onNode(tab and label).assertDoesNotExist()
                    capture("expressive-nav-$width-conversation-collapsed-$theme")
                    ui.onNode(tab and hasContentDescription("ホーム")).performClick().assertIsSelected()
                    toggle.assertContentDescriptionEquals("ナビゲーションを開く").performClick()
                }
            }
        }
    }

    @Test
    fun startupHomeShowsCachedPostsAndDispatchesActionsWithoutProgress() {
        var posts by mutableStateOf(emptyList<TimelineItem>())
        var dark by mutableStateOf(false)
        var retry by mutableStateOf(false)
        var retries = 0
        val actions = mutableListOf<AndroidUiAction>()
        ui.setContent {
            StartupNavigation(TopPage.Home, dark, "ja", onSelect = {}, label = { key, _ -> key }) { colors ->
                HomePage(
                    AndroidScreen.Home(posts, timeline = "home"),
                    colors,
                    dispatch = { actions.add(it) },
                    sessionActions = if (retry) {
                        { TextAction("再試行", colors, icon = UiIcon.Refresh) { retries++ } }
                    } else null,
                )
            }
        }
        val progress = SemanticsMatcher.keyIsDefined(SemanticsProperties.ProgressBarRangeInfo)
        ui.onAllNodesWithText("ホーム").onFirst().assertExists()
        ui.onNode(progress).assertDoesNotExist()
        ui.runOnIdle {
            posts = listOf(TimelineItem(
                "saved", "みずき", "前回の公開投稿", "",
                canReact = true,
                reactions = listOf(
                    TimelineReaction("👏", "👏", "3", selected = false),
                    TimelineReaction("⭐", "⭐", "2", selected = true),
                ),
            ))
        }
        ui.onNodeWithTag("timeline-entry-saved").assertIsDisplayed().assertHasClickAction()
        ui.onNodeWithContentDescription("新しい投稿").assertIsEnabled().performClick()
        ui.onNodeWithContentDescription("ユーザーを検索").assertIsEnabled().performClick()
        ui.runOnIdle {
            assertEquals(listOf(AndroidUiAction.ComposePost, AndroidUiAction.OpenSetting("people")), actions)
        }
        ui.onNode(progress).assertDoesNotExist()
        capture("android-startup-home-light")
        ui.runOnIdle { dark = true }
        capture("android-startup-home-dark")
        ui.runOnIdle { retry = true }
        ui.onNodeWithText("再試行").performClick()
        ui.runOnIdle { assertEquals(1, retries) }
    }

    @Test
    fun startupHomeKeepsTheSamePixelsAcrossScreenRecreation() {
        var restoring by mutableStateOf(true)
        val url = "https://example.com/article"
        val image = TimelineMedia("image", "写真", TimelineMediaKind.Image, imageAspectRatio = 3f)
        val previewImage = "https://example.com/thumbnail.png"
        val preview = zoo.PreviewData("記事のプレビュー", "記事の説明", previewImage, "", "Example")
        val post = TimelineItem(
            "saved", "みずき", url, "12:00",
            media = listOf(image),
            link = url,
            reactions = listOf(TimelineReaction("⭐", "⭐", "2", selected = true)),
            canReact = true,
        )
        val bitmap = Bitmap.createBitmap(4, 4, Bitmap.Config.ARGB_8888).apply {
            eraseColor(android.graphics.Color.CYAN)
        }.asImageBitmap()
        ui.setContent {
            CompositionLocalProvider(
                LocalSavedLinkPreviews provides mapOf(url to preview),
                LocalCachedTimelineImage provides { media -> bitmap.takeIf { media.key == image.key || media.url == previewImage } },
            ) {
                key(restoring) {
                    AndroidShell(TopPage.Home, false, {}) { colors ->
                        HomePage(AndroidScreen.Home(listOf(post), "home"), colors, dispatch = {})
                    }
                }
            }
        }
        ui.onNodeWithText("記事のプレビュー").assertIsDisplayed()
        ui.onNodeWithContentDescription("写真").assertIsDisplayed()
        fun drawScreen(): Bitmap = ui.runOnIdle {
            val view = ui.activity.findViewById<View>(android.R.id.content)
            Bitmap.createBitmap(view.width, view.height, Bitmap.Config.ARGB_8888).also { view.draw(Canvas(it)) }
        }
        ui.onNodeWithContentDescription("新しい投稿").assertIsEnabled()
        val before = drawScreen()
        ui.runOnIdle { restoring = false }
        ui.onNodeWithContentDescription("新しい投稿").assertIsEnabled()
        val after = drawScreen()
        try {
            assertEquals(true, before.sameAs(after))
        } finally {
            before.recycle()
            after.recycle()
        }
    }

    @Test
    fun sensitiveImageCanBeRevealedAndHiddenInPlace() {
        val media = TimelineMedia("photo", "写真", TimelineMediaKind.Image, sensitive = true,
            imageAspectRatio = 2f, blurhash = "LEHV6nWB2yk8pyo0adR*.7kCMdnj")
        val bitmap = Bitmap.createBitmap(8, 8, Bitmap.Config.ARGB_8888).asImageBitmap()
        var loads = 0
        ui.setContent {
            CompositionLocalProvider(LocalTimelineImage provides { loads++; bitmap }) {
                Column(Modifier.width(240.dp)) {
                    TimelineMediaTile(media, AndroidColors(false)) { error("Eye button must not open the image viewer") }
                    Text("後続の投稿")
                }
            }
        }
        val following = ui.onNodeWithText("後続の投稿")
        val before = following.getUnclippedBoundsInRoot()
        ui.onNodeWithContentDescription("写真").assertDoesNotExist()
        ui.runOnIdle { assertEquals(1, loads) }
        ui.onNodeWithContentDescription("画像を表示").performClick()
        ui.onNodeWithContentDescription("写真").assertExists()
        val hide = ui.onNodeWithContentDescription("画像を隠す")
        val imageBounds = ui.onNodeWithContentDescription("写真").getUnclippedBoundsInRoot()
        val hideBounds = hide.getUnclippedBoundsInRoot()
        org.junit.Assert.assertTrue(hideBounds.left > imageBounds.left + 120.dp)
        org.junit.Assert.assertTrue(hideBounds.top < imageBounds.top + 12.dp)
        hide.performClick()
        ui.onNodeWithContentDescription("写真").assertDoesNotExist()
        ui.onNodeWithContentDescription("画像を表示").assertExists()
        assertEquals(before, following.getUnclippedBoundsInRoot())
        ui.runOnIdle { assertEquals(1, loads) }
    }

    @Test
    fun capturesScreensAndSendsNotificationReadOnlyInForeground() {
        val posts = listOf(
            TimelineItem("1", "はる", "Android のライト版を試しました。投稿の背景が読みやすくなりました。", "12:05"),
            TimelineItem("2", "みずき", "共有用の画像を追加します。確認をお願いします。", "11:56"),
            TimelineItem("3", "ゆい", "今日の通話テストは夕方からです。", "11:42"),
        )
        val homePosts = listOf(
            posts[0].copy(canReact = true, canRepost = true, postHeader = PostHeaderData("@haru", "11/21 12:05", PostAudience.Public, null, "misskey.io",
                remoteServer = true, serverRgb = 0x86b300)),
            posts[1].copy(canReact = true, postHeader = PostHeaderData("@mizuki", "11/21 11:56", PostAudience.Local, "開発", "zli.chat")),
            posts[2].copy(canReact = true, canRepost = true, postHeader = PostHeaderData("@yui", "11/21 11:42", PostAudience.Unlisted, null, "zli.chat")),
        )
        val settings = sampleSettings()
        val channels = AndroidScreen.Channels(listOf(
            ChannelSection("ピン留め", listOf(ChannelItem("ops", "運営", unread = true)), ChannelSectionKind.Pinned),
            ChannelSection("参加中", listOf(ChannelItem("dev", "開発", true), ChannelItem("chat", "雑談"),
                ChannelItem("news", "お知らせ"))),
            ChannelSection("ダイレクトメッセージ", listOf(
                ChannelItem("dm", "はる", unread = true, isUserName = true, direct = true, avatar = "fixture-avatar", encrypted = true),
                ChannelItem("read-dm", "ゆい", isUserName = true, direct = true),
                ChannelItem("group-dm", "展示の準備", unread = true, direct = true, groupDm = true),
            ), ChannelSectionKind.DirectMessages),
        ))
        val inbox = AndroidScreen.Notifications(listOf(
            InboxItem("reply", listOf(InboxActor("https://peer.example/users/haru", "はる", "fixture-avatar")),
                "投稿に返信しました", "@mizuki 次のテストでも確認します。", "12:03", true, kind = "reply", destination = "開発"),
            InboxItem("mention", listOf(InboxActor("yui", "ゆい")),
                "開発であなたをメンションしました", "ライト版も読みやすいね。", "11:48", true, kind = "mention", destination = "開発"),
            InboxItem("reaction", listOf(InboxActor("mizuki", "みずき", "fixture-avatar"), InboxActor("nagi", "なぎ")),
                "リアクション · 2件", null, "11:22", false, kind = "like", destination = "misskey.io",
                reactions = listOf(InboxReactionEmoji("🎉"), InboxReactionEmoji(":star:", "fixture-emoji"))),
            InboxItem("follow", listOf(InboxActor("rin", "りん")), "フォローを申請しました", null, "11:15", false,
                followActor = "https://example.test/rin", followActivity = "https://example.test/follow", kind = "follow_request"),
        ))
        val conversation = AndroidScreen.Conversation("dev", "開発", "Zoo の開発と通話のテストについて相談するチャンネルです。",
            posts.mapIndexed { index, post ->
                when (index) {
                    0 -> post.copy(dateDivider = "昨日")
                    1 -> post.copy(dateDivider = "今日", unreadDivider = "新着メッセージ")
                    else -> post
                }
            }, InputState("確認しました。"))
        val avatar = sampleAvatar()
        val reactionEmoji = Bitmap.createBitmap(48, 48, Bitmap.Config.ARGB_8888).apply {
            val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
                color = 0xffedab00.toInt()
                textSize = 44f
                textAlign = Paint.Align.CENTER
            }
            Canvas(this).drawText("★", 24f, 38f, paint)
        }.asImageBitmap()
        val illustratedPost = homePosts.first().copy(
            repostedBy = "みずき", reposterAvatar = "fixture-avatar", canQuoteRenote = true,
            postAuthor = zoo.obj("id" to "haru"),
            quote = TimelineQuote("https://example.test/notes/42", "https://example.test/notes/42", "なぎ", "チケットは当日も受付で購入できます。", emptyList(), handle = "@nagi@example.test",
                dateTime = "11/21 11:45"),
            media = listOf(TimelineMedia("post-image", "投稿画像", TimelineMediaKind.Image, imageAspectRatio = 16f / 9f),
                TimelineMedia("post-video", "投稿動画", TimelineMediaKind.Video, sensitive = true)),
        )
        val embeddedPost = illustratedPost.copy(media = emptyList(), body = "会場からのお知らせです。")
        val illustratedMessage = posts.first().copy(media = listOf(
            TimelineMedia("channel-image", "添付画像", TimelineMediaKind.Image, attachmentId = "channel-image"),
            TimelineMedia("channel-video", "添付動画", TimelineMediaKind.Video, attachmentId = "channel-video"),
        ))
        val richPost = homePosts.first().copy(
            avatar = "fixture-avatar",
            reactions = listOf(TimelineReaction(":star:", ":star:", "2", false, "fixture-emoji")),
            body = "# リリースノート\n**今日の変更** は _ここ_ で確認できます。 :party:\n> 次回の予定\n~~旧手順~~ → [新しい手順](https://example.test/guide)",
            emoji = mapOf(":party:" to TimelineMedia("fixture-emoji", "party", TimelineMediaKind.Image)),
            linkCard = EntryCard("Zoo Android ガイド", "通話、通知、投稿の使い方", "https://example.test/guide", "example.test"),
        )
        val richMessage = posts.first().copy(
            body = "連携カードの代替本文",
            richContent = EntryRichContent(
                blocks = listOf(
                    EntryContentText("**ビルド結果**"),
                    EntryCard("Android の CI", "**Debug ビルド**と lint が完了しました。",
                        "https://example.test/build", "GitHub Actions",
                        listOf(EntryCardField("ブランチ", "android-ui", code = true))),
                ),
                hidesBody = true,
            ),
        )
        val searchResults = AndroidScreen.Search(SearchScreenState(
            "会議 資料", "会議 資料", GlobalSearchType.All,
            listOf(
                SearchResultItem("message:m1", "はる", "…次の**会議**の資料を共有します。`資料.md` を確認してください。", "11/21 12:05", "開発"),
                SearchResultItem("file:f1", "みずき", "会議資料_2026-11.pdf", "11/20 18:30", "開発", file = true, fileSize = "1.2 MB"),
                SearchResultItem("message:m2", "ゆい", "資料の 3 ページ目に通話テストの結果を足しました。", "11/18 09:12", "運営", inThread = true),
                SearchResultItem("message:m3", "なぎ", "資料ありがとう。明日読みます。", "2025/12/03 21:40", "はる", dm = true),
            ),
            loaded = true, canLoadOlder = true, searchedUntil = "2025-12",
            filters = searchFilterChoices,
        ))
        val channelSettings = AndroidScreen.ChannelSettings("開発", listOf(
            SettingsGroup("チャンネルの管理", listOf(
                SettingsEntry.Destination("channel-info", "チャンネル情報", categoryIcon = UiIcon.ChannelHash),
                SettingsEntry.Destination("members", "メンバー一覧", "8 人", UiIcon.Groups),
                SettingsEntry.Destination("add-member", "メンバーを追加", categoryIcon = UiIcon.UserAdd),
            )),
            SettingsGroup("自分の設定", listOf(
                SettingsEntry.Destination("channel-notification-settings", "通知", "メンション", UiIcon.Bell),
                SettingsEntry.Destination("pin", "ピン留め", categoryIcon = UiIcon.Pin),
            )),
            SettingsGroup("確認が必要な操作", listOf(
                SettingsEntry.Confirmation("leave", "退出"),
                SettingsEntry.Confirmation("archive", "アーカイブ", UiIcon.Archive),
            )),
        ))
        val channelNotifications = AndroidScreen.ChannelSettings("開発", listOf(
            SettingsGroup("", listOf(
                SettingsEntry.Choice("notification:all", "すべての投稿", false, "通常のチャンネル投稿も届きます"),
                SettingsEntry.Choice("notification:mentions", "メンション", true, "自分への返信やリアクションも届きます"),
                SettingsEntry.Choice("notification:mute", "メンション以外を通知しない", false, "自分への明示的なメンションだけ届きます"),
            )),
        ), notificationsOnly = true)
        val gallery = galleryMap()
        val cases = listOf(
            "quote-renote" to AndroidScreen.NewPost(InputState("当日が楽しみです。"), emptyList(), false, "unlisted",
                quoting = illustratedPost.copy(body = "@mizuki", postHeader = illustratedPost.postHeader?.copy(
                    audience = PostAudience.Unlisted, server = "social.example", remoteServer = true))),
            "quote-sensitive" to AndroidScreen.NewPost(InputState(), emptyList(), false, "public",
                quoting = illustratedPost.copy(body = "", media = illustratedPost.media.filter { it.sensitive })),
            "sending-home" to AndroidScreen.Home(listOf(homePosts.first().copy(
                id = "pending", entryKey = "pending", body = "次の展示も楽しみです。", delivery = EntryDelivery.Sending,
                canReact = false, canRepost = false,
            )) + homePosts),
            "mention-channel" to conversation.copy(entries = listOf(
                posts[0].copy(body = "@mizuki 明日の受付をお願いします。", mentionsCurrentUser = true),
                posts[1].copy(body = "@here 会場は10時に開きます。"),
                posts[2].copy(body = "連絡先は desk@example.test です。"),
            ), input = InputState()),
            "typing-channel" to conversation.copy(input = InputState(notices = listOf("はるさんが入力中…"))),
            "home-rich" to AndroidScreen.Home(listOf(richPost)),
            "edit-original" to AndroidScreen.EditEntry(InputState("受付は10時半です。", expanded = true), "受付は10時です。"),
            "composer-limit" to AndroidScreen.NewPost(InputState("展示のご案内。".repeat(159)), emptyList(), false, "public"),
            "reaction-offline" to AndroidScreen.Home(listOf(illustratedPost.copy(media = emptyList(), quote = null,
                operationStatus = mapOf(EntryOperation.React to EntryOperationStatus.Offline)))),
            "repost-pending" to AndroidScreen.Home(listOf(illustratedPost.copy(media = emptyList(), quote = null,
                operationStatus = mapOf(EntryOperation.Repost to EntryOperationStatus.Sending)))),
            "embedded-post" to AndroidScreen.Home(listOf(embeddedPost)),
            "shared-post-link" to conversation.copy(entries = listOf(posts.first().copy(body = "昨日のお知らせです。", postLinks = listOf("https://zli.chat/home/posts/42" to "42")))),
            "article-preview" to conversation.copy(entries = listOf(posts.first().copy(body = "当日の行き方はこちらです。",
                link = "https://gallery.example/access", linkCard = EntryCard("展示会場へのアクセスと開場時間",
                    "駅から会場までの道順と、当日の入場方法をご案内します。", "https://gallery.example/access", "美術館だより",
                    image = TimelineMedia("photo", "展示会場", TimelineMediaKind.Image, url = "https://gallery.example/cover"), summaly = true)))),

            "channel-rich" to conversation.copy(entries = listOf(richMessage), input = InputState()),
            "home" to AndroidScreen.Home(homePosts),
            "home-media" to AndroidScreen.Home(listOf(illustratedPost)),
            "quote-unavailable" to AndroidScreen.Home(homePosts.take(2).mapIndexed { index, post ->
                post.copy(quote = TimelineQuote("https://example.test/notes/$index", null, "", "", emptyList(), local = index == 0))
            }),
            "channel-media" to conversation.copy(entries = listOf(illustratedMessage), input = InputState()),
            "channels" to channels,
            "notifications" to inbox,
            "follow-response" to inbox.copy(items = listOf(inbox.items.last().copy(followResponse = FollowResponse.Accepted))),
            "notifications-history-error" to inbox.copy(appendFailed = true),
            "channel-save-error" to AndroidScreen.EditChannel("チャンネルを編集", "開発", "展示の準備", "保存", true,
                saveError = "保存できませんでした。接続を確認して、もう一度保存してください。"),
            "post-attachment-retry" to AndroidScreen.NewPost(InputState("展示の写真"), emptyList(), false,
                attached = listOf(RecentPhoto("poster", "展示.png", true))),
            "chat-attachment-retry" to conversation.copy(input = InputState("写真を共有します",
                files = listOf("poster" to "展示.png"), thumbnails = mapOf("poster" to gallery), failedFiles = setOf("poster"))),
            "profile-follow-pending" to AndroidScreen.Profile("はる", "@mizuki", emptyList(), FollowState.Follow, followBusy = true),

            "bubble" to AndroidScreen.Bubble(posts.take(2), InputState(live = true), listOf("はる", "ゆい")),
            "settings" to AndroidScreen.Settings(settings),
            "settings-admin" to adminIndex(::sampleSettingLabel),
            "navigation-cache" to AndroidScreen.SettingsDetail("画面遷移キャッシュ", listOf(
                SettingsGroup("", listOf(
                    SettingsEntry.Choice("navigation-cache:0", "オフ", false),
                    SettingsEntry.Choice("navigation-cache:4", "4 件", false),
                    SettingsEntry.Choice("navigation-cache:8", "8 件", true),
                    SettingsEntry.Choice("navigation-cache:16", "16 件", false),
                ), description = sampleSettingLabel("androidNavigationCache.description") +
                    " " + sampleSettingLabel("android.navigationCache.reloadHint")),
                SettingsGroup(sampleSettingLabel("android.navigationCache.clearDetail"),
                    listOf(SettingsEntry.Action("clear-navigation-cache", sampleSettingLabel("android.navigationCache.clear"), UiIcon.Delete))),
            ), scopeNote = sampleSettingLabel("settings.scopeDevice")),
            "attachment-cache" to AndroidScreen.SettingsDetail(sampleSettingLabel("androidAttachmentCache.title"), listOf(
                SettingsGroup("",
                    listOf("オフ", "128 MiB", "256 MiB", "512 MiB", "1 GiB", "2 GiB").mapIndexed { index, label ->
                        SettingsEntry.Choice("attachment-cache:$index", label, index == 3)
                    }, description = sampleSettingLabel("androidAttachmentCache.description")),
            ), scopeNote = sampleSettingLabel("settings.scopeDevice")),
            "settings-labs" to AndroidScreen.SettingsDetail(sampleSettingLabel("labs.tab"), listOf(
                SettingsGroup("", listOf(
                    SettingsEntry.Toggle("messageTranslation", sampleSettingLabel("labs.features.messageTranslation.name"),
                        true, sampleSettingLabel("android.settings.messageTranslationDescription")),
                ), description = sampleSettingLabel("labs.experimentalNote")),
            ), scopeNote = sampleSettingLabel("settings.scopeDevice")),
            "post-loading-replies" to AndroidScreen.Post(homePosts.first(), emptyList(), InputState(), loading = true),
            "conversation-idle" to conversation.copy(input = InputState()),
            "conversation" to conversation,
            "composer" to conversation.copy(input = InputState("確認しました。", expanded = true)),
            "thread" to AndroidScreen.Thread("開発", posts.first(), posts.drop(1), InputState()),
            "thread-settings" to AndroidScreen.SettingsDetail("スレッド設定", listOf(
                SettingsGroup("スレッド", listOf(SettingsEntry.Destination("thread-leave", "退出"),
                    SettingsEntry.Destination("thread-members", "参加者", "2"))),
            )),
            "thread-members" to AndroidScreen.Directory("スレッドの参加者", "", listOf(
                SelectionItem("haru", "はる", isUserName = true),
                SelectionItem("yui", "ゆい", isUserName = true),
            )),
            "group-dm" to AndroidScreen.Directory("ダイレクトメッセージを作成", "", listOf(
                SelectionItem("haru", "はる", isUserName = true, selected = true),
                SelectionItem("yui", "ゆい", isUserName = true, selected = true),
                SelectionItem("mizuki", "みずき", isUserName = true, selected = false),
            ), "開始", canSubmit = true, encryption = false),
            "entry-edit" to AndroidScreen.EditEntry(InputState("次のテストでも確認します。", expanded = true)),
            "people-search" to AndroidScreen.Directory("ユーザーを検索", "はる", listOf(
                SelectionItem("haru", "はる", "@haru", isUserName = true),
            )),
            "bubble-participants" to AndroidScreen.Directory("参加者", "", listOf(
                SelectionItem("haru", "はる", isUserName = true),
                SelectionItem("yui", "ゆい", isUserName = true),
            )),
            "post" to AndroidScreen.Post(homePosts.first(), homePosts.drop(1), InputState()),
            "post-compose" to AndroidScreen.NewPost(
                InputState("新しい画面を共有します。"), emptyList(), true, visibility = "public", federate = true,
            ),
            "post-compose-federation-off" to AndroidScreen.NewPost(
                InputState("新しい画面を共有します。"), emptyList(), true, visibility = "unlisted", federate = false,
            ),
            "profile" to AndroidScreen.Profile("はる :party:", "@nagi と Android 版をテストしています。 :party: [展示の案内](https://example.com/exhibit)",
                homePosts.map {
                    it.copy(author = "はる", postHeader = it.postHeader?.copy(handle = "@haru", channel = null, server = "social.example"))
                }, FollowState.Follow, handle = "@haru@social.example", avatar = avatar, originalAvailable = true,
                remoteHost = "social.example", nameEmojis = richPost.emoji),
            "directory" to AndroidScreen.Directory("チャンネルを探す", "", listOf(SelectionItem("dev", "開発"))),
            "search-prompt" to AndroidScreen.Search(SearchScreenState("", "", GlobalSearchType.All, recent = listOf(
                RecentSearch("展示", GlobalSearchType.All),
                RecentSearch("会場案内", GlobalSearchType.Messages),
                RecentSearch("はる", GlobalSearchType.All, SearchDirectory.Users),
            ))),
            "search-candidates" to AndroidScreen.Search(SearchScreenState("展示", "展示", GlobalSearchType.All,
                directory = SearchDirectory.Channels, candidates = listOf(
                    SearchCandidate("exhibition", SearchDirectory.Channels, "展示準備"),
                    SearchCandidate("venue", SearchDirectory.Channels, "展示会場", privateChannel = true),
                ))),
            "search" to searchResults,
            "search-files" to AndroidScreen.Search(SearchScreenState("資料", "資料", GlobalSearchType.Files,
                searchResults.state.results.filter { it.file }, loaded = true, searchedUntil = "2025-12")),
            "search-older" to AndroidScreen.Search(SearchScreenState("議事録", "議事録", GlobalSearchType.Messages,
                loaded = true, canLoadOlder = true, searchedUntil = "2025-12")),
            "search-filtered" to AndroidScreen.Search(searchResults.state.copy(filters = searchFilterChoices.copy(
                from = listOf("haru", "yui"), inChannels = listOf("dev"), mine = true))),
            "search-error" to AndroidScreen.Search(SearchScreenState("議事録", "議事録", GlobalSearchType.All, error = true)),
            "channel-edit" to AndroidScreen.EditChannel("チャンネルを作成", "開発", "", "作成", true,
                creating = true, privateChannel = true, sensitive = false, encrypted = true),
            "channel-settings" to channelSettings,
            "channel-members" to AndroidScreen.Directory("メンバー", "", listOf(
                SelectionItem("haru", "はる", isUserName = true),
                SelectionItem("yui", "ゆい", isUserName = true),
            )),
            "channel-add-member" to AndroidScreen.Directory("メンバーを追加", "", listOf(
                SelectionItem("mizuki", "みずき", "@mizuki", isUserName = true),
                SelectionItem("yui", "ゆい", "@yui", isUserName = true, unavailable = "参加済み"),
            )),
            "settings-detail" to notificationSettings(listOf(
                SettingsEntry.Destination("os-notifications", "アプリの通知", "許可済み")), ::sampleSettingLabel),
            "login" to AndroidScreen.SignIn(false),
            "login-restoring" to AndroidScreen.SignIn(true),
            "startup-post-link" to AndroidScreen.PostLoading(online = true, failed = false),
            "call" to AndroidScreen.Call("はる", true, avatar = avatar, hasUser = true),
            "call-active" to AndroidScreen.Call("はる", false, active = true, muted = true, speaker = true,
                avatar = avatar, hasUser = true, minimize = true, pictureInPicture = true,
                connectedAt = TestTimeSource().markNow() - 84.seconds),
            "call-outgoing" to AndroidScreen.Call("はる", false, avatar = avatar, hasUser = true,
                minimize = true, status = "呼出中"),
        )
        var screen by mutableStateOf<AndroidScreen>(cases.first().second)
        var dark by mutableStateOf(false)
        var foreground by mutableStateOf(false)
        var emojiPicker by mutableStateOf(false)
        val actions = mutableListOf<AndroidUiAction>()
        val sharedPost = object : PostPreviewSource {
            override fun watch(id: String) {}
            override fun release(id: String) {}
            override fun retry(id: String) {}
            override fun read(id: String) = PostPreview.Loaded("なぎ", "会場は北口から徒歩5分です。受付は10時に開きます。", "fixture-avatar",
                listOf(TimelineMedia("photo", "会場案内図", TimelineMediaKind.Image, imageAspectRatio = 16f / 9f)))
        }
        ui.setContent {
            CompositionLocalProvider(LocalMentionProfiles provides mapOf("mizuki" to zoo.obj("display_name" to "みずき", "avatar_url" to "fixture-avatar")),
                LocalPostPreviews provides sharedPost, LocalTimelineImage provides { when (it.key) { "fixture-emoji" -> reactionEmoji; "photo" -> gallery; else -> avatar } }) {
                AndroidScreens(screen, dark, foreground || screen is AndroidScreen.Call || screen is AndroidScreen.Home, dispatch = { action ->
                    actions.add(action)
                    if (action is AndroidUiAction.SearchMessages) {
                        val search = (screen as? AndroidScreen.Search)?.state
                        if (search != null) screen = AndroidScreen.Search(search.copy(text = action.text, query = action.text))
                    }
                    if (action == AndroidUiAction.UseInputTool(InputTool.Emoji)) emojiPicker = true
                    if (action == AndroidUiAction.OpenChannelSettings("dev")) {
                        screen = channelSettings
                    } else if (action == AndroidUiAction.OpenSetting("channel-notification-settings")) {
                        screen = channelNotifications
                    }
                }, language = "ja", remoteAudioLevel = { .4f }, loadNotificationAvatar = { if (it == "fixture-emoji") reactionEmoji else avatar }) { item, modifier ->
                    if (item.id == "poster") androidx.compose.foundation.Image(gallery, item.label, modifier)
                    else Box(modifier.background(Color.Gray), contentAlignment = Alignment.Center) { Text(item.label) }
                }
            }
            if (emojiPicker) {
                val choices = remember {
                    listOf(
                        "スマイリーと感情" to "😀 😊 😂 🥰 😎 🥳",
                        "アクティビティ" to "🎉 🎁 ⚽ 🎮 🎈 🎊",
                        "動物と自然" to "🐶 🦊 🐼 🐻 🐸 🐵 🦁 🐯 🐧 🦄 🦋 🐙 🌸 🌻",
                        "飲み物・食べ物" to "🍕 🍩 ☕ 🎂",
                    ).flatMap { (category, glyphs) ->
                        glyphs.split(' ').map { EmojiChoice(it, it, it, category = category) }
                    } + EmojiChoice("🐱", "🐱", "cat", keywords = "ねこ", category = "動物と自然")
                }
                EmojiPicker("絵文字", AndroidColors(dark), choices,
                    custom = listOf(EmojiChoice(":party:", "", "party", "fixture-emoji", category = "イベント")),
                    loadKitchen = {
                        KitchenChoices(listOf(EmojiChoice("1f600", "😀", "grinning face"), EmojiChoice("1f431", "🐱", "cat"))) {
                            listOf(EmojiChoice("kitchen:1f431_1f600", "😀🐱", "cat duo", "fixture-emoji"))
                        }
                    }, loadImage = { reactionEmoji }, dismiss = { emojiPicker = false }) { emojiPicker = false }
            }
        }
        for ((name, example) in cases) {
            for (night in listOf(false, true)) {
                ui.runOnIdle { screen = example; dark = night }
                ui.waitForIdle()
                if (name == "quote-sensitive") {
                    ui.onNodeWithText("センシティブな内容を含む").assertIsDisplayed()
                    ui.onNodeWithContentDescription("引用元を外す").performClick()
                    ui.runOnIdle { assertEquals(AndroidUiAction.RemoveQuote, actions.last()) }
                }
                if (name == "post") {
                    val author = (example as AndroidScreen.Post).root.author
                    ui.onNodeWithText("${author}さんに返信", useUnmergedTree = true).assertIsDisplayed()
                    ui.onNodeWithTag("post-channel-search").assertDoesNotExist()
                }
                if (name == "quote-renote") {
                    ui.onNodeWithText("引用元の投稿").assertIsDisplayed()
                    ui.onNodeWithText("@mizuki", useUnmergedTree = true).assertIsDisplayed()
                    ui.onNodeWithText("11/21 12:05").assertIsDisplayed()
                    val quote = ui.onNodeWithTag("composer-quote").getUnclippedBoundsInRoot()
                    val toolbar = ui.onNodeWithTag("post-actions").getUnclippedBoundsInRoot()
                    val editor = ui.onNodeWithTag("post-body").getUnclippedBoundsInRoot()
                    check(editor.bottom < quote.top && quote.bottom < toolbar.top)
                    ui.onNodeWithContentDescription("公開範囲：ホーム").performClick()
                    ui.onNodeWithText("パブリック").assertDoesNotExist()
                    ui.onNodeWithText("フォロワー").performClick()
                    ui.runOnIdle { assertEquals(AndroidUiAction.SelectPostVisibility("followers"), actions.last()) }
                }
                if (name == "post-attachment-retry" || name == "chat-attachment-retry") {
                    fun target(label: String) = ui.onNodeWithContentDescription("展示.png" + label)
                        .fetchSemanticsNode().touchBoundsInRoot
                    check(!target("のアップロードを再試行").overlaps(target("を添付から外す")))
                    if (name == "post-attachment-retry") {
                        check(!target("の説明を編集").overlaps(target("をセンシティブに指定")))
                    }
                }
                if (name in setOf("conversation-idle", "thread", "conversation", "composer")) {
                    ui.onNodeWithContentDescription("入力欄を広げる").assertDoesNotExist()
                    ui.onNodeWithContentDescription("入力欄を縮める").assertDoesNotExist()
                    ui.onNodeWithTag("conversation-timeline").assertIsDisplayed()
                }
                if (name == "conversation" || name == "composer") {
                    ui.onNode(hasSetTextAction()).performSemanticsAction(SemanticsActions.RequestFocus).assertIsFocused()
                    val send = ui.onNodeWithContentDescription("送信")
                    send.assertTouchWidthIsEqualTo(48.dp).assertTouchHeightIsEqualTo(48.dp)
                    val bounds = send.fetchSemanticsNode().touchBoundsInRoot
                    val root = ui.onRoot().getUnclippedBoundsInRoot()
                    val inset = with(ui.density) { 12.dp.toPx() }
                    check(with(ui.density) { root.right.toPx() - bounds.right == inset && root.bottom.toPx() - bounds.bottom == inset }) {
                        "Expected 8dp outside and 4dp inside the composer: $bounds / $root"
                    }
                }
                if (name == "channel-rich") {
                    ui.onNodeWithText("Android の CI", useUnmergedTree = true).assertIsDisplayed()
                    ui.onNodeWithText("連携カードの代替本文").assertDoesNotExist()
                }
                if (name == "home-rich") {
                    ui.onNodeWithText("Zoo Android ガイド", useUnmergedTree = true).assertIsDisplayed()
                    ui.onNodeWithContentDescription(":party:", useUnmergedTree = true).assertIsDisplayed()
                    ui.onNodeWithContentDescription(":star:", useUnmergedTree = true).assertIsDisplayed()
                    ui.onNodeWithTag("timeline-avatar", useUnmergedTree = true).assertIsDisplayed()
                    ui.onNodeWithContentDescription("はる", useUnmergedTree = true).assertDoesNotExist()
                }
                if (name == "channels") {
                    // Finding and creating channels use separate actions in the header.
                    ui.onNodeWithText("チャンネルを探す").assertDoesNotExist()
                    for (label in listOf("チャンネルを探す", "チャンネルを作成", "DMを作成")) {
                        ui.onNodeWithContentDescription(label).assertHasClickAction()
                            .assertWidthIsEqualTo(48.dp).assertHeightIsEqualTo(48.dp)
                    }
                    val browse = ui.onNodeWithContentDescription("チャンネルを探す").getUnclippedBoundsInRoot()
                    val create = ui.onNodeWithContentDescription("チャンネルを作成").getUnclippedBoundsInRoot()
                    assertEquals(browse.top, create.top)
                    check(browse.right <= create.left)
                    val dmAvatar = ui.onNodeWithTag("timeline-avatar", useUnmergedTree = true).assertIsDisplayed()
                        .assertWidthIsEqualTo(AndroidControlSize.icon).assertHeightIsEqualTo(AndroidControlSize.icon)
                        .getUnclippedBoundsInRoot()
                    val colors = AndroidColors(night)
                    val unreadNameColor = if (night) Color.White else colors.foreground
                    val titleStart = ui.onNodeWithText("開発", useUnmergedTree = true).getUnclippedBoundsInRoot().left
                    assertEquals(28.dp, dmAvatar.left)
                    assertEquals(8.dp, titleStart - dmAvatar.right)
                    for ((title, unread) in listOf(
                        "開発" to true, "雑談" to false, "はる" to true, "ゆい" to false, "展示の準備" to true,
                    )) {
                        val layouts = mutableListOf<TextLayoutResult>()
                        val name = ui.onNodeWithText(title, useUnmergedTree = true)
                        name.performSemanticsAction(SemanticsActions.GetTextLayoutResult) { it(layouts) }
                        val style = layouts.single().layoutInput.style
                        assertEquals(if (unread) unreadNameColor else colors.readConversationName, style.color)
                        val weight = when {
                            unread -> FontWeight.Bold
                            title == "ゆい" -> FontWeight.Medium
                            else -> FontWeight.Normal
                        }
                        assertEquals(weight, style.fontWeight)
                        assertEquals(16.sp, style.fontSize)
                        assertEquals(titleStart, name.getUnclippedBoundsInRoot().left)
                    }
                }
                if (name == "notifications") {
                    assertRemoteMention("@mizuki 次のテストでも確認します。")
                    ui.onNodeWithText("未読").assertDoesNotExist()
                    ui.onNodeWithText("リアクション · 2件").assertIsDisplayed()
                    ui.onNodeWithText("🎉").assertIsDisplayed()
                    ui.onNodeWithContentDescription(":star:").assertDoesNotExist()
                    ui.onNodeWithContentDescription("みずき", useUnmergedTree = true).assertIsDisplayed()
                    ui.onNodeWithText("みずき ほか1人").assertIsDisplayed()
                    ui.onAllNodesWithContentDescription("未読", useUnmergedTree = true).assertCountEquals(2)
                }
                if (name == "quote-unavailable") {
                    ui.onAllNodesWithText("引用元の投稿を表示できません").assertCountEquals(2)
                    ui.onNodeWithText("引用元を開く").performClick()
                    ui.runOnIdle {
                        val action = actions.last() as AndroidUiAction.ActOnEntry
                        assertEquals(EntryOperation.Quote, action.operation)
                        assertEquals(homePosts[1].id, action.item.id)
                    }
                }
                if (name == "home-media") {
                    val repost = ui.onNodeWithText("みずきさんがリノート", useUnmergedTree = true)
                        .assertIsDisplayed().getUnclippedBoundsInRoot()
                    val author = ui.onNodeWithText("@haru", useUnmergedTree = true).getUnclippedBoundsInRoot()
                    check(repost.left < author.left && repost.bottom <= author.top)
                    ui.onNodeWithText("11/21 11:45").performClick()
                    ui.runOnIdle { assertEquals(AndroidUiAction.ActOnEntry(illustratedPost, EntryOperation.Quote), actions.last()) }
                    ui.runOnIdle { actions.clear() }
                    ui.onNodeWithText("なぎ", useUnmergedTree = true).assertIsDisplayed().performTouchInput { click() }
                    ui.runOnIdle { assertEquals(AndroidUiAction.ActOnEntry(illustratedPost, EntryOperation.Quote), actions.single()) }
                    ui.onNodeWithContentDescription("投稿画像").assertIsDisplayed()
                }
                if (name == "channel-media") {
                    ui.onNodeWithContentDescription("添付画像").assertIsDisplayed()
                    ui.onNodeWithText("動画を再生").assertIsDisplayed().performClick()
                    ui.runOnIdle {
                        check(actions.last() == AndroidUiAction.ActOnEntry(illustratedMessage, EntryOperation.Media, "channel-video"))
                    }
                }
                if (name == "home") {
                    val nameBounds = ui.onNodeWithText("@haru", useUnmergedTree = true).getUnclippedBoundsInRoot()
                    val dateBounds = ui.onNodeWithText("11/21 12:05", useUnmergedTree = true).getUnclippedBoundsInRoot()
                    val serverBounds = ui.onNodeWithText("misskey.io", useUnmergedTree = true).getUnclippedBoundsInRoot()
                    check(nameBounds.right < dateBounds.left && serverBounds.top > dateBounds.top)
                    ui.onNodeWithContentDescription("パブリック", useUnmergedTree = true).assertIsDisplayed()
                    ui.onNodeWithContentDescription("ローカルのみ", useUnmergedTree = true).assertIsDisplayed()
                    val channelBounds = ui.onNodeWithText("#開発", useUnmergedTree = true)
                        .assertIsDisplayed().getUnclippedBoundsInRoot()
                    check(channelBounds.bottom - channelBounds.top == serverBounds.bottom - serverBounds.top)
                    val channelHandle = ui.onNodeWithText("@mizuki", useUnmergedTree = true).getUnclippedBoundsInRoot()
                    check(channelBounds.top - channelHandle.bottom == serverBounds.top - nameBounds.bottom)
                    val firstPost = hasAnyAncestor(hasTestTag("timeline-entry-1"))
                    val controls = listOf("返信", "リノート", "リアクションを追加", "その他の投稿操作").map { label ->
                        ui.onNode(firstPost and hasContentDescription(label), useUnmergedTree = true)
                            .assertHasClickAction().assertIsEnabled().assertHeightIsEqualTo(36.dp).getUnclippedBoundsInRoot()
                    }
                    val postBounds = ui.onNodeWithTag("timeline-entry-1", useUnmergedTree = true).getUnclippedBoundsInRoot()
                    val bodyBounds = ui.onNode(firstPost and hasText(homePosts.first().body), useUnmergedTree = true)
                        .getUnclippedBoundsInRoot()
                    check(controls.first().left == bodyBounds.left && controls.last().right == postBounds.right - 16.dp)
                    val gaps = controls.zipWithNext { left, right -> (right.left - left.right).value }
                    check(gaps.max() - gaps.min() <= 1f)
                    ui.onNode(hasAnyAncestor(hasTestTag("timeline-entry-2")) and hasContentDescription("リノート"),
                        useUnmergedTree = true).assertIsNotEnabled()
                }
                if (name == "channels") {
                    // Full-text search is a tab of its own; the channel list keeps only its channel finder.
                    ui.onAllNodesWithContentDescription("検索").assertCountEquals(1)
                    ui.onNode(isSelectable() and hasContentDescription("検索")).assertIsNotSelected().assertHasClickAction()
                }
                if (name == "search") {
                    ui.onNode(isSelectable() and hasContentDescription("検索")).assertIsSelected()
                    ui.onNodeWithText("暗号化されたチャンネルは検索の対象外です。").assertIsDisplayed()
                    // Terms are marked in the snippet's text and in file names, but not inside code.
                    fun marked(prefix: String) = ui.onNode(hasText(prefix, substring = true), useUnmergedTree = true)
                        .fetchSemanticsNode().config[SemanticsProperties.Text].single().let { text ->
                            text.spanStyles.filter { it.item.background != Color.Unspecified }
                                .map { text.text.substring(it.start, it.end) }
                        }
                    check(marked("…次の会議") == listOf("会議", "資料")) { marked("…次の会議").toString() }
                    check(marked("会議資料_2026") == listOf("会議", "資料")) { marked("会議資料_2026").toString() }
                    ui.onNodeWithTag("search-scope-all").assertTextEquals("すべて").assertIsSelected()
                        .assertTouchHeightIsEqualTo(48.dp)
                    ui.onNodeWithText("運営 · スレッドの返信", useUnmergedTree = true).assertIsDisplayed()
                    ui.onNodeWithText("1.2 MB", useUnmergedTree = true).assertIsDisplayed()
                    ui.onNodeWithTag("global-search-results").performScrollToNode(hasText("さらに古い結果を検索"))
                    ui.onNodeWithText("2025-12 まで検索しました").assertIsDisplayed()
                    ui.onNodeWithText("さらに古い結果を検索").assertHeightIsEqualTo(48.dp)
                    ui.onNodeWithTag("global-search-results").performScrollToIndex(0)
                }
                if (name == "search-files") {
                    ui.onNodeWithTag("search-scope-files").assertTextEquals("ファイル").assertIsSelected()
                    ui.onNodeWithText("2025-12 まで検索しました").assertIsDisplayed()
                    ui.onNodeWithText("さらに古い結果を検索").assertDoesNotExist()
                }
                if (name == "search-older") {
                    ui.onNodeWithText("2025-12 までに見つかりませんでした。さらに古い期間を検索できます。").assertIsDisplayed()
                    ui.onNodeWithText("さらに古い結果を検索").assertIsDisplayed()
                }
                if (name == "search-error") ui.onNodeWithText("再試行").assertHasClickAction()
                if (name == "search-filtered") {
                    // Chosen filters name what they narrow to, as Web's picker buttons.
                    ui.onNodeWithText("送信者: 2 件").assertIsDisplayed()
                    ui.onNodeWithText("チャンネル: 開発").assertIsDisplayed()
                    ui.onNode(isToggleable() and hasText("自分が参加中")).assertIsOn()
                    ui.onNode(isToggleable() and hasText("ボットを除く")).assertIsOff()
                }
                if (name == "search-prompt") {
                    ui.onNodeWithContentDescription("ワークスペースを検索").assertIsDisplayed()
                    ui.onAllNodesWithText("さらに古い結果を検索").assertCountEquals(0)
                }
                if (name == "profile-follow-pending") {
                    ui.onNodeWithText("@mizuki", useUnmergedTree = true).assertIsDisplayed()
                }
                if (name == "profile") {
                    ui.onNodeWithText("@haru@social.example").assertIsDisplayed()
                    ui.onAllNodesWithContentDescription(":party:", useUnmergedTree = true).assertCountEquals(2)
                    ui.onNodeWithContentDescription("公開プロフィールを開く").assertHasClickAction()
                    ui.onNodeWithText("フォロー").assertHasClickAction()
                }
                if (name == "post-compose") {
                    val audience = ui.onNodeWithContentDescription("公開範囲：パブリック").assertHasClickAction()
                    val federation = ui.onNodeWithContentDescription("ActivityPub で配信").assertIsOn()
                    check(audience.getUnclippedBoundsInRoot().top == federation.getUnclippedBoundsInRoot().top)
                    val tools = ui.onNodeWithTag("post-tools").getUnclippedBoundsInRoot()
                    val post = ui.onNodeWithText("投稿").getUnclippedBoundsInRoot()
                    val actions = ui.onNodeWithTag("post-actions").getUnclippedBoundsInRoot()
                    check(tools.left == actions.left && post.right == actions.right && post.left - tools.right >= 8.dp)
                }
                if (name == "post-compose-federation-off") {
                    ui.onNodeWithContentDescription("公開範囲：ホーム").assertIsDisplayed()
                    ui.onNodeWithContentDescription("ActivityPub で配信").assertIsOff()
                }
                if (name == "call") {
                    ui.onNodeWithText("応答").assertHasClickAction()
                    ui.onNodeWithText("拒否").assertHasClickAction()
                    val answer = ui.onNodeWithTag("incoming-call-応答", useUnmergedTree = true)
                        .assertWidthIsEqualTo(76.dp).assertHeightIsEqualTo(76.dp).getUnclippedBoundsInRoot()
                    val decline = ui.onNodeWithTag("incoming-call-拒否", useUnmergedTree = true)
                        .assertWidthIsEqualTo(76.dp).assertHeightIsEqualTo(76.dp).getUnclippedBoundsInRoot()
                    check(answer.right < decline.left && answer.top == decline.top)
                }
                if (name == "call-active") {
                    ui.onNodeWithText("ミュート").assertIsOn()
                    ui.onNodeWithText("スピーカー").assertIsOn()
                    ui.onNodeWithText("01:24").assertIsDisplayed()
                    ui.onNodeWithContentDescription("その他の操作").performClick()
                    ui.onNodeWithText("通話画面をしまう").assertHasClickAction()
                    ui.onNodeWithText("通話を小窓で表示").performClick()
                    ui.runOnIdle { assertEquals(AndroidUiAction.FloatCall, actions.last()) }
                }
                if (name == "call-outgoing") {
                    ui.onNodeWithText("ミュート").assertIsOff().performClick()
                    ui.runOnIdle { assertEquals(AndroidUiAction.MuteCall, actions.last()) }
                    ui.onNodeWithText("スピーカー").assertIsOff().performClick()
                    ui.runOnIdle { assertEquals(AndroidUiAction.SpeakerCall, actions.last()) }
                }
                if (example is AndroidScreen.Call) {
                    if (example.active) ui.mainClock.advanceTimeBy(150)
                    ui.onNodeWithTag("call-avatar").assertWidthIsEqualTo(88.dp).assertHeightIsEqualTo(88.dp)
                }
                capture("$name-${if (night) "dark" else "light"}")
                if (example === channelSettings) {
                    val theme = if (night) "dark" else "light"
                    ui.mainClock.autoAdvance = false
                    try {
                        ui.onNodeWithText("通知").performClick()
                        ui.waitForIdle()
                        ui.mainClock.advanceTimeBy(128)
                        ui.onNodeWithText("すべての投稿").assertIsDisplayed()
                        ui.onNodeWithText("メンバー一覧", useUnmergedTree = true).assertIsDisplayed()
                        capture("motion-channel-notifications-open-$theme")
                        ui.mainClock.advanceTimeBy(300)
                        ui.runOnIdle {
                            androidx.compose.runtime.snapshots.Snapshot.withMutableSnapshot { screen = channelSettings }
                        }
                        ui.mainClock.advanceTimeBy(112)
                        capture("motion-channel-notifications-back-$theme")
                    } finally {
                        ui.mainClock.autoAdvance = true
                    }
                    ui.waitForIdle()
                }
                if (name == "embedded-post") {
                    ui.onNodeWithContentDescription("リノート").assertIsDisplayed().performClick()
                    ui.onNodeWithText("引用リノート").assertIsDisplayed()
                    capture("renote-menu-${if (night) "dark" else "light"}", withSheet = true)
                    val operation = if (night) EntryOperation.Repost else EntryOperation.QuoteRenote
                    ui.onNodeWithText(if (night) "リノート" else "引用リノート").performClick()
                    ui.runOnIdle { assertEquals(AndroidUiAction.ActOnEntry(embeddedPost, operation), actions.last()) }
                }
            }
        }
        for (night in listOf(false, true)) {
            ui.runOnIdle { screen = cases.first { it.first == "post-compose" }.second; dark = night }
            ui.onNodeWithContentDescription("絵文字").performClick()
            ui.onNodeWithText("🎉").assertIsDisplayed()
            ui.onNodeWithText("スマイリーと感情").assertIsDisplayed()
            ui.onNodeWithText("アクティビティ").assertIsDisplayed()
            capture("emoji-picker-${if (night) "dark" else "light"}", bottomDialog = true)
            ui.onNodeWithTag("emoji-search").performTextInput("cat")
            ui.onNodeWithContentDescription("cat").assertIsDisplayed()
            ui.onNodeWithText("🎉").assertDoesNotExist()
            ui.onNodeWithText("カスタム").performClick()
            ui.onNodeWithContentDescription("party").assertIsDisplayed()
            ui.onNodeWithText("イベント").assertIsDisplayed()
            capture("emoji-picker-custom-${if (night) "dark" else "light"}", bottomDialog = true)
            ui.onNodeWithText("Emoji Kitchen").performClick()
            ui.onNodeWithContentDescription("1つ目の絵文字：grinning face").assertIsDisplayed()
            ui.onNodeWithContentDescription("2つ目の絵文字：cat").assertIsDisplayed()
            ui.onNodeWithContentDescription("組み合わせのプレビュー").assertIsDisplayed()
            ui.onNodeWithText("Emoji Kitchenの画像はGoogleから読み込みます。").assertIsDisplayed()
            capture("emoji-picker-kitchen-${if (night) "dark" else "light"}", bottomDialog = true)
            ui.onNodeWithContentDescription("2つ目の絵文字：cat").performClick()
            ui.onNodeWithContentDescription("grinning face").performClick()
            ui.onNodeWithContentDescription("2つ目の絵文字：grinning face").assertIsDisplayed()
            ui.onNodeWithText("この組み合わせは未対応です。").assertIsDisplayed()
            ui.onNodeWithContentDescription("2つ目の絵文字：grinning face").performClick()
            ui.onNodeWithContentDescription("cat").performClick()
            ui.onNodeWithText("この組み合わせを追加").performClick()
        }
        ui.runOnIdle { screen = cases.first { it.first == "post-compose" }.second }
        ui.onNodeWithContentDescription("公開範囲：パブリック").performClick()
        ui.onNodeWithText("パブリック").assertIsSelected()
        captureMenu("post-audience-menu")
        for (audience in listOf("ホーム", "フォロワー")) {
            ui.onNodeWithText(audience).assertIsDisplayed().assertIsNotSelected()
        }
        ui.onNodeWithText("ローカルのみ").assertDoesNotExist()
        ui.onNodeWithText("ホーム").performClick()
        ui.onNodeWithContentDescription("ActivityPub で配信").performClick()
        ui.runOnIdle {
            check(actions.takeLast(2) == listOf(
                AndroidUiAction.SelectPostVisibility("unlisted"),
                AndroidUiAction.OpenSetting("toggle-federation"),
            ))
            screen = AndroidScreen.Home(homePosts)
        }
        val firstPost = hasAnyAncestor(hasTestTag("timeline-entry-1"))
        ui.onNode(firstPost and hasContentDescription("返信"), useUnmergedTree = true).performTouchInput {
            click(center.copy(x = center.x + 15.dp.toPx()))
        }
        for (label in listOf("リノート", "リアクションを追加", "その他の投稿操作")) {
            ui.onNode(firstPost and hasContentDescription(label), useUnmergedTree = true).performClick()
        }
        ui.onNodeWithText("本文をコピー").assertIsDisplayed()
        ui.runOnIdle {
            val entry = homePosts.first()
            check(actions.takeLast(3) == listOf(
                AndroidUiAction.ReplyToPost(entry.id),
                AndroidUiAction.ActOnEntry(entry, EntryOperation.Repost),
                AndroidUiAction.ActOnEntry(entry, EntryOperation.React),
            ))
        }
        ui.runOnIdle { screen = channels }
        for (item in listOf("チャンネルを探す", "チャンネルを作成", "DMを作成")) {
            ui.onNodeWithContentDescription(item).performClick()
        }
        ui.runOnIdle {
            assertEquals(listOf(AndroidUiAction.Browse, AndroidUiAction.CreateChannel, AndroidUiAction.CreateDm), actions.takeLast(3))
        }
        val pinned = ui.onNodeWithText("ピン留め")
        val joined = ui.onNodeWithText("参加中")
        pinned.performClick()
        ui.onNodeWithText("運営").assertDoesNotExist()
        ui.onNodeWithText("開発").assertIsDisplayed()
        joined.performSemanticsAction(SemanticsActions.Collapse)
        ui.onNodeWithText("開発").assertDoesNotExist()
        ui.onNodeWithText("はる").assertIsDisplayed()
        pinned.performSemanticsAction(SemanticsActions.Expand)
        ui.onNodeWithText("運営").assertIsDisplayed()
        ui.onNodeWithText("開発").assertDoesNotExist()
        joined.performClick()
        ui.onNodeWithText("開発").assertIsDisplayed()
        val dm = ui.onNodeWithText("ダイレクトメッセージ")
        dm.performClick()
        ui.onNodeWithText("はる").assertDoesNotExist()
        ui.onNodeWithContentDescription("DMを作成").performTouchInput { click() }
        ui.runOnIdle { assertEquals(AndroidUiAction.CreateDm, actions.last()) }
        ui.onNodeWithText("はる").assertDoesNotExist()
        dm.performSemanticsAction(SemanticsActions.Expand)
        ui.onNodeWithText("はる").assertIsDisplayed()
        ui.onNode(isSelectable() and hasContentDescription("検索")).performClick()
        ui.runOnIdle { screen = searchResults }
        ui.onNodeWithTag("global-search-field").performTextReplacement("会議")
        ui.onNodeWithTag("search-scope-all").assertIsSelected()
        ui.onNodeWithTag("search-scope-messages").assertIsNotSelected().assertTouchHeightIsEqualTo(48.dp).performClick()
        ui.onNodeWithText("みずき", useUnmergedTree = true).performClick()
        ui.onNodeWithTag("global-search-results").performScrollToNode(hasText("さらに古い結果を検索"))
        ui.onNodeWithText("さらに古い結果を検索").performClick()
        ui.runOnIdle {
            check(actions.takeLast(5) == listOf(
                AndroidUiAction.Navigate(TopPage.Search),
                AndroidUiAction.SearchMessages("会議"),
                AndroidUiAction.SelectSearchType(GlobalSearchType.Messages),
                AndroidUiAction.OpenSearchResult("file:f1"),
                AndroidUiAction.LoadOlderResults,
            )) { "Search actions: ${actions.takeLast(5)}" }
        }
        ui.runOnIdle { screen = cases.first { it.first == "edit-original" }.second }
        ui.onNodeWithContentDescription("送信").assertDoesNotExist()
        ui.onNodeWithContentDescription("保存").assertIsEnabled().performClick()
        ui.runOnIdle { assertEquals(AndroidUiAction.UseInputTool(InputTool.Send), actions.last()) }
        ui.runOnIdle { screen = cases.first { it.first == "group-dm" }.second }
        ui.onNodeWithText("はる").performClick()
        ui.onNodeWithText("開始").performClick()
        ui.runOnIdle {
            check(AndroidUiAction.SelectResult("haru") in actions)
            check(AndroidUiAction.OpenSetting("submit-dm") in actions)
            screen = conversation
        }
        ui.onNodeWithText("開発").assertHasClickAction().performClick()
        ui.onNodeWithText("設定と詳細").assertIsDisplayed().performClick()
        ui.onNode(hasText("通知") and hasText("メンション")).performClick()
        for (label in listOf("すべての投稿", "メンション", "メンション以外を通知しない")) {
            ui.onNodeWithText(label).assertIsDisplayed()
        }
        ui.onNodeWithText("メンション以外を通知しない").performClick()
        ui.runOnIdle {
            check(actions.contains(AndroidUiAction.OpenChannelSettings("dev")))
            check(actions.contains(AndroidUiAction.OpenSetting("notification:mute")))
            check(actions.none { it is AndroidUiAction.ViewedNotification })
            screen = inbox
            foreground = true
        }
        ui.waitForIdle()
        ui.mainClock.advanceTimeBy(650)
        ui.runOnIdle {
            val readIds = actions.filterIsInstance<AndroidUiAction.ViewedNotification>().map { it.id }
            check(readIds.sorted() == listOf("mention", "reply")) { "Read actions: $readIds" }
        }
        ui.onNodeWithText("すべて既読").assertDoesNotExist()
    }

    /** Shows the search screen with filter choices; the dispatch reflects choices as the adapter would. */
    private fun showSearchFilters(actions: MutableList<AndroidUiAction>): (Boolean) -> Unit {
        var screen by mutableStateOf(AndroidScreen.Search(SearchScreenState("会議", "会議", GlobalSearchType.All,
            loaded = true, filters = searchFilterChoices)))
        var dark by mutableStateOf(false)
        ui.setContent {
            AndroidScreens(screen, dark, true, dispatch = { action ->
                actions += action
                // Reflect the choice as the adapter would, so the sheet shows it.
                val filters = screen.state.filters
                when (action) {
                    is AndroidUiAction.SelectSearchFilter -> screen = AndroidScreen.Search(screen.state.copy(filters =
                        if (action.field == SearchFilterField.From) filters.copy(from = action.ids) else filters.copy(inChannels = action.ids)))
                    is AndroidUiAction.ToggleSearchFilter -> screen = AndroidScreen.Search(screen.state.copy(filters =
                        if (action.flag == SearchFilterFlag.Mine) filters.copy(mine = !filters.mine) else filters.copy(noBots = !filters.noBots)))
                    else -> Unit
                }
            }, language = "ja") { _, _ -> }
        }
        return { ui.runOnIdle { dark = it } }
    }

    @Test
    fun searchFiltersPickSendersInASheet() {
        val actions = mutableListOf<AndroidUiAction>()
        val setDark = showSearchFilters(actions)
        val sender = ui.onNodeWithTag("search-filter-from").assertTouchHeightIsEqualTo(48.dp).assertIsNotSelected()
        val target = sender.fetchSemanticsNode().touchBoundsInRoot
        ui.onRoot().performTouchInput { click(target.topCenter + Offset(0f, 1f)) }
        // The user comes first, marked as themselves.
        ui.onNodeWithText("はる（自分）").assertIsDisplayed()
        ui.onNodeWithText("ゆい").performClick()
        capture("search-filter-sheet-light", withSheet = true)
        setDark(true)
        capture("search-filter-sheet-dark", withSheet = true)
        setDark(false)
        ui.onNodeWithTag("search-filter-field").performTextInput("@nagi")
        ui.onNodeWithText("はる（自分）").assertDoesNotExist()
        ui.onNodeWithText("なぎ").performClick()
        ui.onNodeWithText("選択を外す").performClick()
        ui.runOnIdle {
            check(actions.filterIsInstance<AndroidUiAction.SelectSearchFilter>().map { it.ids } ==
                listOf(listOf("yui"), listOf("yui", "nagi"), emptyList())) { actions.toString() }
        }
    }

    @Test
    fun leavingCustomDatesShowsTheSelectedPeriodWhileTheSheetCloses() {
        val actions = mutableListOf<AndroidUiAction>()
        showSearchFilters(actions)
        ui.onNodeWithTag("search-filter-period").performScrollTo().performClick()
        ui.onNodeWithTag("search-period-custom").performClick()
        ui.onNodeWithTag("search-period-after").assertIsDisplayed()
        ui.mainClock.autoAdvance = false
        try {
            val anytime = ui.onNodeWithTag("search-period-anytime")
            anytime.performClick()
            ui.mainClock.advanceTimeByFrame()
            anytime.assertIsSelected()
            ui.onNodeWithTag("search-period-after").assertDoesNotExist()
            assertEquals(listOf(AndroidUiAction.SelectSearchPeriod(null, null)),
                actions.filterIsInstance<AndroidUiAction.SelectSearchPeriod>())
        } finally {
            ui.mainClock.autoAdvance = true
        }
        ui.onNodeWithTag("search-period-anytime").assertDoesNotExist()
    }

    @Test
    fun refreshingHomeKeepsNewNotesButtonAndPostInPlace() {
        val post = TimelineItem("cached", "はる", "取得済みの本文", "12:05")
        var loading by mutableStateOf(true)
        val actions = mutableListOf<AndroidUiAction>()
        ui.setContent {
            AndroidScreens(AndroidScreen.Home(listOf(post), newNoteCount = 2, loadingNewNotes = loading),
                false, true, dispatch = { actions.add(it) }, language = "ja") { _, _ -> }
        }
        val button = ui.onNodeWithText("新しい投稿を見る", substring = true)
        val entry = ui.onNodeWithTag("timeline-entry-cached")
        val buttonBounds = button.assertIsDisplayed().fetchSemanticsNode().boundsInRoot
        val entryBounds = entry.assertIsDisplayed().fetchSemanticsNode().boundsInRoot
        ui.onNodeWithContentDescription("読み込み中").assertIsDisplayed()
        capture("home-loading-new-notes")
        button.performTouchInput { click(topCenter) }
        ui.runOnIdle {
            check(AndroidUiAction.ShowNewNotes in actions)
            loading = false
        }
        ui.onNodeWithContentDescription("読み込み中").assertDoesNotExist()
        assertEquals(buttonBounds, button.fetchSemanticsNode().boundsInRoot)
        assertEquals(entryBounds, entry.fetchSemanticsNode().boundsInRoot)
    }

    @Test
    fun loadingRepliesKeepsPostInPlace() {
        val post = TimelineItem("root", "はる", "取得済みの本文", "12:05")
        var loading by mutableStateOf(true)
        ui.setContent {
            AndroidScreens(AndroidScreen.Post(post, emptyList(), InputState(), loading = loading),
                false, true, dispatch = {}, language = "ja") { _, _ -> }
        }
        val progress = ui.onNode(SemanticsMatcher.keyIsDefined(SemanticsProperties.ProgressBarRangeInfo))
        val entry = ui.onNodeWithTag("timeline-entry-root")
        progress.assertIsDisplayed()
        val bounds = entry.assertIsDisplayed().fetchSemanticsNode().boundsInRoot
        ui.runOnIdle { loading = false }
        progress.assertDoesNotExist()
        assertEquals(bounds, entry.fetchSemanticsNode().boundsInRoot)
    }

    @Test
    fun feedsOfferRetryWithoutHidingPostsOrShowingAnEmptyState() {
        val actions = mutableListOf<AndroidUiAction>()
        val post = TimelineItem("post", "はる", "取得済みの本文", "12:05")
        var screen by mutableStateOf<AndroidScreen>(AndroidScreen.Home(emptyList(), timeline = "home", loadFailed = true))
        ui.setContent {
            AndroidScreens(screen, false, true, dispatch = { actions.add(it) }, language = "ja") { _, _ -> }
        }
        fun retry(expected: AndroidUiAction) {
            ui.runOnIdle { actions.clear() }
            ui.onNodeWithText("再試行").assertIsDisplayed().performClick()
            ui.runOnIdle { check(expected in actions) }
        }
        ui.onNodeWithText("タイムラインを取得できませんでした。").assertIsDisplayed()
        retry(AndroidUiAction.RetryTimeline)
        ui.runOnIdle { screen = AndroidScreen.Home(listOf(post), timeline = "home", loadFailed = true) }
        ui.onNodeWithText("取得済みの本文").assertIsDisplayed()
        retry(AndroidUiAction.RetryTimeline)
        ui.runOnIdle { screen = AndroidScreen.Post(post, emptyList(), InputState(), loadFailed = true) }
        ui.onNodeWithText("取得済みの本文").assertIsDisplayed()
        retry(AndroidUiAction.RetryPost)
        ui.runOnIdle { screen = AndroidScreen.Profile("はる", "", emptyList(), postsPending = true, postsLoadFailed = true) }
        ui.onNodeWithText("表示できる投稿はありません").assertDoesNotExist()
        retry(AndroidUiAction.RetryProfile)
    }

    @Test
    fun emojiPickerFitsSixColumnsOnPhone() {
        assertEmojiColumns(6)
    }

    private fun assertEmojiColumns(expected: Int) {
        val choices = ("😀 😃 😄 😁 😆 😅 😂 🙂 🙃 😉 😊 😇 🥰 😍 🤩 😘 😋 😛 😜 🤪 " +
            "😎 🤓 🧐 🥳 👍 👋 🙌 👏 ✨ 🔥 🎉 🎈 🐶 🐱 🦊 🐼 🐻 🌈 🚀 🌍 🌸 🍕")
            .split(' ').mapIndexed { i, glyph -> EmojiChoice("emoji-$i", glyph, "emoji-$i") }
        ui.setContent {
            EmojiPicker(
                "絵文字", AndroidColors(dark = false), choices, custom = emptyList(),
                loadKitchen = { null }, loadImage = { null }, dismiss = {}, select = {},
            )
        }
        val first = ui.onNodeWithContentDescription("emoji-0").getUnclippedBoundsInRoot()
        val last = ui.onNodeWithContentDescription("emoji-${expected - 1}").getUnclippedBoundsInRoot()
        val next = ui.onNodeWithContentDescription("emoji-$expected").getUnclippedBoundsInRoot()
        check(last.top == first.top && next.top > first.top)
        check(first.right - first.left >= 48.dp)
    }

    private val searchFilterChoices = SearchFilterState(
        people = listOf(
            SearchFilterOption("haru", "はる（自分）", "@haru"),
            SearchFilterOption("mizuki", "みずき", "@mizuki"),
            SearchFilterOption("nagi", "なぎ", "@nagi"),
            SearchFilterOption("yui", "ゆい", "@yui"),
        ),
        channels = listOf(
            SearchFilterOption("dev", "開発", mark = SearchFilterMark.Channel),
            SearchFilterOption("ops", "運営", mark = SearchFilterMark.PrivateChannel),
            SearchFilterOption("random", "雑談", mark = SearchFilterMark.Channel),
        ),
    )

    @Test
    @Config(qualifiers = "ja-rJP-w360dp-h820dp-xhdpi")
    fun capturesNativeMathInAPost() {
        val body = """
            # MFM と数式
            本文の途中に \(x^ 2 + y_ i\) を入れられます。
            > **引用**の1行目
            > 2行目も同じ引用に含まれます。
            > 3行目まで一本の線が続きます。
            \[\frac{1}{2} + \sqrt[3]{8} + \underline{x} + \mathbb{R}\]
            <center>行列の例</center>
            \[A = \begin{pmatrix}1 & 2 \\ 3 & 4\end{pmatrix}\]
            ```kotlin
            val energy = mass * c * c
            ```
            ```python
            def energy(mass, c):
                return mass * c * c
            ```
        """.trimIndent()
        val entry = TimelineItem("mfm-sample", "はる", body, "10:00",
            canReact = true, canRepost = true,
            postHeader = PostHeaderData("@haru", "11/28 10:00", PostAudience.Public, null, "zli.chat"))
        ui.setContent {
            AndroidScreens(AndroidScreen.Home(listOf(entry), timeline = "home"),
                false, foreground = true, dispatch = {}, language = "ja") { _, _ -> }
        }
        // Syntax highlighting runs off the main thread. Wait for the actual keyword color
        // to appear in the screen before saving the capture.
        // 数式フォントも別スレッドで読み込む。仮フォントのまま撮らないよう、
        // 色が付き、再レイアウト後の描画が安定するまで待つ。
        var previous: IntArray? = null
        var stableSince = 0L
        ui.waitUntil(timeoutMillis = 5_000) {
            ui.runOnIdle {
                val view = ui.activity.findViewById<View>(android.R.id.content)
                val bitmap = Bitmap.createBitmap(view.width, view.height, Bitmap.Config.ARGB_8888)
                try {
                    view.draw(Canvas(bitmap))
                    val pixels = IntArray(bitmap.width * bitmap.height)
                    bitmap.getPixels(pixels, 0, bitmap.width, 0, 0, bitmap.width, bitmap.height)
                    if (!pixels.contentEquals(previous)) {
                        previous = pixels
                        stableSince = System.nanoTime()
                    }
                    System.nanoTime() - stableSince >= 500_000_000L && pixels.any { it == 0xffa62635.toInt() }
                } finally {
                    bitmap.recycle()
                }
            }
        }
        capture("android-mfm-native")
        val bitmap = checkNotNull(android.graphics.BitmapFactory.decodeFile("build/reports/android-ui/android-mfm-native.png"))
        try {
            val quoteColor = AndroidColors(false).secondary.toArgb()
            val pixels = IntArray(bitmap.width * bitmap.height)
            bitmap.getPixels(pixels, 0, bitmap.width, 0, 0, bitmap.width, bitmap.height)
            val longestQuoteLine = (0 until bitmap.width).maxOf { x ->
                var run = 0
                var longest = 0
                for (y in 0 until bitmap.height) {
                    run = if (pixels[y * bitmap.width + x] == quoteColor) run + 1 else 0
                    longest = maxOf(longest, run)
                }
                longest
            }
            org.junit.Assert.assertTrue("The quote line should span three rows", longestQuoteLine >= 120)
            org.junit.Assert.assertFalse("Valid formulae should not display parse errors", pixels.any {
                android.graphics.Color.red(it) > 220 && android.graphics.Color.green(it) < 50 &&
                    android.graphics.Color.blue(it) < 50
            })
        } finally {
            bitmap.recycle()
        }
    }

    @Test
    fun captureImageViewerActions() {
        val bitmap = Bitmap.createBitmap(720, 480, Bitmap.Config.ARGB_8888).apply {
            eraseColor(0xff7fa7cc.toInt())
            val canvas = Canvas(this)
            val paint = Paint(Paint.ANTI_ALIAS_FLAG)
            paint.color = 0xffffdf88.toInt()
            canvas.drawCircle(500f, 160f, 68f, paint)
            paint.color = 0xff315873.toInt()
            canvas.drawOval(-160f, 260f, 880f, 840f, paint)
        }.asImageBitmap()
        val item = TimelineMedia("sunset", "夕景", TimelineMediaKind.Image, url = "https://example.org/sunset.png")
        val exports = mutableListOf<Pair<TimelineMedia, ImageExport>>()
        ui.setContent {
            CompositionLocalProvider(LocalTimelineImage provides { bitmap }) {
                TimelineImagePages(TimelineMediaSelection(listOf(item), 0),
                    export = { image, action -> exports.add(image to action) }) {}
            }
        }
        ui.onNodeWithContentDescription("夕景").assertIsDisplayed()
        capture("timeline-image-viewer")
        for (label in listOf("保存", "共有")) {
            ui.onNodeWithContentDescription(label).assertWidthIsAtLeast(48.dp).assertHeightIsAtLeast(48.dp).performClick()
        }
        ui.runOnIdle { assertEquals(listOf(item to ImageExport.Save, item to ImageExport.Share), exports) }
    }

    @Test
    @Config(qualifiers = "ja-rJP-w320dp-h640dp-xhdpi")
    fun deleteRequiresConfirmationAndCannotRepeatWhileSending() {
        var dark by mutableStateOf(false)
        var sending by mutableStateOf(false)
        val actions = mutableListOf<String>()
        ui.setContent {
            val colors = AndroidColors(dark)
            val body = "展示の案内を共有します。"
            AndroidScreens(AndroidScreen.Home(listOf(TimelineItem("exhibit", "はる", body, "12:05"))),
                dark, foreground = true, dispatch = {}, language = "ja") { _, _ -> }
            DeleteEntryDialog(colors, body, if (sending) EntryOperationStatus.Sending else null,
                cancel = { actions += "cancel" },
                delete = { actions += "delete"; sending = true })
        }
        for (night in listOf(false, true)) {
            ui.runOnIdle { dark = night }
            ui.onNodeWithText("削除").assertIsDisplayed().assertHeightIsAtLeast(48.dp)
            capture("delete-confirm-${if (night) "dark" else "light"}", centeredDialog = true)
        }
        ui.onNodeWithText("キャンセル").performClick()
        ui.runOnIdle { assertEquals(listOf("cancel"), actions) }
        ui.onNodeWithText("削除").performClick()
        ui.onNodeWithText("削除").assertIsNotEnabled()
        ui.onNodeWithText("キャンセル").assertIsNotEnabled()
        ui.runOnIdle { assertEquals(listOf("cancel", "delete"), actions) }
    }

    @Test
    fun backAndOutsideTapCancelDeletionExceptWhileSending() {
        var status by mutableStateOf<EntryOperationStatus?>(null)
        val actions = mutableListOf<String>()
        ui.setContent {
            DeleteEntryDialog(AndroidColors(false), "展示の案内", status,
                cancel = { actions += "cancel" }, delete = { actions += "delete" })
        }
        fun dismissBothWays() = ui.runOnIdle {
            val dialog = ShadowDialog.getLatestDialog() as ComponentDialog
            dialog.onBackPressedDispatcher.onBackPressed()
            for (action in listOf(MotionEvent.ACTION_DOWN, MotionEvent.ACTION_UP)) {
                val outside = MotionEvent.obtain(0, 0, action, -100f, -100f, 0)
                try { dialog.dispatchTouchEvent(outside) } finally { outside.recycle() }
            }
        }
        dismissBothWays()
        ui.runOnIdle {
            assertEquals(listOf("cancel", "cancel"), actions)
            status = EntryOperationStatus.Sending
        }
        dismissBothWays()
        ui.runOnIdle { assertEquals(listOf("cancel", "cancel"), actions) }
    }

    @Test
    @Config(qualifiers = "ja-rJP-w600dp-h320dp-xhdpi")
    fun largeTextInShortWindowKeepsInputAndSaveReachable() {
        var name by mutableStateOf("")
        var saved: String? = null
        RuntimeEnvironment.setFontScale(1.8f)
        ui.setContent {
            val colors = AndroidColors(true)
            ZooDialog(colors, onDismissRequest = {}, title = { Text("端末名を変更") },
                text = {
                    assertEquals(1.8f, LocalDensity.current.fontScale, 0.001f)
                    LabeledField("端末名", name, colors) { name = it }
                },
                dismissButton = { DialogAction("キャンセル", UiIcon.Close) {} },
                confirmButton = { DialogAction("保存", UiIcon.Save, enabled = name.isNotBlank()) { saved = name } })
        }
        ui.onNodeWithText("保存").assertIsNotEnabled()
        ui.onNode(hasSetTextAction()).performScrollTo().performTextInput("図書館")
        ui.onNodeWithText("保存").performScrollTo().assertIsDisplayed().performClick()
        ui.runOnIdle { assertEquals("図書館", saved) }
    }

    @Test
    fun captureDownloadConfirmation() {
        var dark by mutableStateOf(false)
        var cancelled = false
        var confirmed = false
        ui.setContent {
            val entry = TimelineItem("exhibit", "はる", "展示の案内を共有します。", "12:05",
                attachments = listOf("pdf" to "展示の案内.pdf"))
            AndroidScreens(AndroidScreen.Conversation("dev", "開発", "", listOf(entry), InputState()),
                dark, foreground = true, dispatch = {}, language = "ja") { _, _ -> }
            AttachmentDownloadDialog("展示の案内.pdf", "1.5 MB", AndroidColors(dark),
                { cancelled = true }, { confirmed = true })
        }
        for (night in listOf(false, true)) {
            ui.runOnIdle { dark = night }
            capture("attachment-download-${if (night) "dark" else "light"}", centeredDialog = true)
        }
        ui.onNodeWithText("キャンセル").performClick()
        ui.runOnIdle { assertEquals(true, cancelled); assertEquals(false, confirmed) }
        ui.onNode(hasText("ダウンロード") and hasClickAction()).performClick()
        ui.runOnIdle { assertEquals(true, confirmed) }
    }

    @Test
    fun capturesWebhookAndSlackCards() {
        var dark by mutableStateOf(false)
        val entries = listOf(
            TimelineItem("webhook", "Webhook", "", "12:05", richContent = EntryRichContent(listOf(
                EntryContentPanel(
                    blocks = listOf(EntryContentText("本番環境への反映が完了しました。")),
                    title = "<plain>デプロイ完了 (本番)</plain>",
                    showAccent = true,
                    accent = androidx.compose.ui.graphics.Color(0xff5865f2),
                ),
            ))),
            TimelineItem("slack", "Slack", "", "12:06", richContent = EntryRichContent(listOf(
                EntryContentPanel(
                    blocks = listOf(
                        EntryContentText("異常を3件検出"),
                        EntryContentText("録画 https://example.test/video"),
                    ),
                    title = "[同期に失敗](https://example.test/logs)",
                    showAccent = true,
                    accent = androidx.compose.ui.graphics.Color(0xffa30200),
                ),
            ))),
        )
        ui.setContent {
            AndroidScreens(AndroidScreen.Conversation("dev", "開発", "", entries, InputState()),
                dark, foreground = true, dispatch = {}, language = "ja") { _, _ -> }
        }
        ui.onNodeWithText("デプロイ完了 (本番)").assertIsDisplayed()
        ui.onNodeWithText("異常を3件検出").assertIsDisplayed()
        val video = ui.onNodeWithText("録画 https://example.test/video").assertIsDisplayed()
            .fetchSemanticsNode().config[SemanticsProperties.Text].single()
        val videoLink = video.getLinkAnnotations(0, video.length).single().item as androidx.compose.ui.text.LinkAnnotation.Url
        assertEquals("https://example.test/video", videoLink.url)
        val heading = ui.onNodeWithText("同期に失敗").assertIsDisplayed()
            .fetchSemanticsNode().config[SemanticsProperties.Text].single()
        val link = heading.getLinkAnnotations(0, heading.length).single().item as androidx.compose.ui.text.LinkAnnotation.Url
        assertEquals("https://example.test/logs", link.url)
        for (night in listOf(false, true)) {
            ui.runOnIdle { dark = night }
            capture("webhook-slack-cards-${if (night) "dark" else "light"}")
        }
    }

    @Test
    @Config(qualifiers = "ja-rJP-w760dp-h480dp-land-xhdpi")
    fun wideConversationBubbleKeepsOnlyTheConversation() {
        var dark by mutableStateOf(false)
        val messages = listOf(TimelineItem("1", "はる", "明日の展示は10時からです。", "10:00"))
        ui.setContent {
            CompositionLocalProvider(LocalConversationWindow provides true) {
                AndroidScreens(AndroidScreen.Conversation("dev", "開発", "", messages, InputState()),
                    dark, true, dispatch = {}, language = "ja") { _, _ -> }
            }
        }
        ui.onNodeWithTag("navigation-rail").assertDoesNotExist()
        ui.onNodeWithText("明日の展示は10時からです。").assertIsDisplayed()
        capture("os-conversation-bubble-light")
        ui.runOnIdle { dark = true }
        capture("os-conversation-bubble-dark")
    }

    @Test
    @Config(qualifiers = "ja-rJP-w320dp-h760dp-xhdpi")
    fun quoteKeepsTheFullTimestampAtTheRightOfTheAuthorAtDoubleFontSize() {
        val quote = TimelineQuote("https://example.test/notes/42", "42", "とても長い投稿者の表示名です",
            "展示についてのお知らせ", emptyList(), handle = "@nagi@example.test", dateTime = "11/21 11:45")
        val post = TimelineItem("post", "はる", "楽しみです", "12:05", quote = quote)
        ui.setContent {
            CompositionLocalProvider(LocalDensity provides androidx.compose.ui.unit.Density(LocalDensity.current.density, 2f)) {
                AndroidScreens(AndroidScreen.Home(listOf(post)), dark = false, foreground = true,
                    dispatch = {}, language = "ja") { _, _ -> }
            }
        }
        val name = ui.onNodeWithText(quote.author, useUnmergedTree = true).getUnclippedBoundsInRoot()
        val time = ui.onNodeWithText(quote.dateTime, useUnmergedTree = true).assertIsDisplayed()
        val bounds = time.getUnclippedBoundsInRoot()
        val card = ui.onNodeWithText(quote.body).getUnclippedBoundsInRoot()
        val handle = ui.onNodeWithText(requireNotNull(quote.handle), useUnmergedTree = true).assertIsDisplayed()
        val id = handle.getUnclippedBoundsInRoot()
        check(id.right > id.left && name.right <= id.left && id.right <= bounds.left)
        check(bounds.top < name.bottom && bounds.bottom > name.top && id.top < bounds.bottom && id.bottom > bounds.top)
        val idLayouts = mutableListOf<TextLayoutResult>()
        handle.performSemanticsAction(SemanticsActions.GetTextLayoutResult) { it(idLayouts) }
        check(idLayouts.single().isLineEllipsized(0))
        assertEquals(card.right, bounds.right)
        val layouts = mutableListOf<TextLayoutResult>()
        time.performSemanticsAction(SemanticsActions.GetTextLayoutResult) { it(layouts) }
        with(layouts.single()) {
            assertEquals(1, lineCount)
            assertEquals(quote.dateTime.length, getLineEnd(0, visibleEnd = true))
            check(!isLineEllipsized(0) && getLineRight(0) <= size.width)
        }
    }

    @Test
    fun renoteAndOriginalOpenOnlyTheSelectedRowsMenu() {
        val original = TimelineItem("note", "Alex", "Meeting", "12:05")
        val renote = original.copy(entryKey = "renote", repostedBy = "Sam")
        ui.setContent {
            AndroidScreens(AndroidScreen.Home(listOf(original, renote)), dark = false, foreground = true,
                dispatch = {}, language = "ja") { _, _ -> }
        }
        ui.onAllNodesWithContentDescription("その他の投稿操作")[1].performClick()
        ui.onAllNodesWithText("本文をコピー").assertCountEquals(1)
    }

    private fun assertRemoteMention(body: String) {
        val text = ui.onNodeWithText(body, useUnmergedTree = true).assertIsDisplayed()
            .fetchSemanticsNode().config[SemanticsProperties.Text].single()
        val link = text.getLinkAnnotations(0, text.length).single().item as androidx.compose.ui.text.LinkAnnotation.Url
        assertEquals("https://peer.example/@mizuki", link.url)
    }

    @Test
    fun conversationTranslatesReceivedMessagesWithoutOfferingDraftTranslation() {
        var dark by mutableStateOf(false)
        val draft = "明日は何時に集まりますか？"
        val entry = TimelineItem("meeting", "Alex", "Let's meet at ten tomorrow.", "12:05",
            postHeader = PostHeaderData("@alex", "12:05", PostAudience.Public, null, "peer.example", remoteServer = true),
            translation = MessageTranslation("v1", "ja", { true }, { "@mizuki 明日は10時に集まりましょう。" }))
        ui.setContent {
            AndroidScreens(AndroidScreen.Conversation("dev", "開発", "", listOf(entry), InputState(draft, draftKey = "dev")),
                dark, foreground = true, dispatch = {}, language = "ja") { _, _ -> }
        }
        ui.onNodeWithText("翻訳する").assertIsDisplayed()
        ui.onNodeWithTag("timeline-entry-meeting").performTouchInput { longClick() }
        ui.onNodeWithText("翻訳").performClick()
        assertRemoteMention("@mizuki 明日は10時に集まりましょう。")
        for (night in listOf(false, true)) {
            ui.runOnIdle { dark = night }
            capture("translation-message-${if (night) "dark" else "light"}")
        }
        ui.onNodeWithText("原文を表示").performClick()
        ui.onNodeWithText("@mizuki 明日は10時に集まりましょう。").assertDoesNotExist()
        ui.onNodeWithText("翻訳を表示").performClick()
        assertRemoteMention("@mizuki 明日は10時に集まりましょう。")
        ui.onNodeWithText(draft).assertIsDisplayed().performClick()
        ui.onNodeWithContentDescription("下書きを翻訳").assertDoesNotExist()
        ui.onNodeWithContentDescription("翻訳を元に戻す").assertDoesNotExist()
    }

    @Test
    fun capturesComposerCompletions() = checkComposerCompletions()

    @Test
    @Config(qualifiers = "ja-rJP-w320dp-h640dp-xhdpi")
    fun warmMentionWithLargeText() = checkComposerCompletions(width = 320, fontScale = 1.8f)

    @Test
    @Config(qualifiers = "ja-rJP-w600dp-h760dp-xhdpi")
    fun warmMentionInWideWindow() = checkComposerCompletions(width = 600)

    private fun checkComposerCompletions(width: Int? = null, fontScale: Float = 1f) {
        RuntimeEnvironment.setFontScale(fontScale)
        val avatar = sampleAvatar()
        val people = MentionCandidates(listOf(
            zoo.obj("id" to "a", "user_name" to "mika", "display_name" to "美香", "avatar_url" to "fixture-avatar"),
            zoo.obj("id" to "b", "user_name" to "minato", "display_name" to "湊"),
        ), setOf("a", "b"), warmMemberIds = setOf("a"))
        val tags = ChannelHashtags(mapOf("開発" to "1", "開発相談" to "2")) { _, _ -> }
        var dark by mutableStateOf(false)
        var input by mutableStateOf(InputState(mentionCandidates = people))
        val entries = listOf(TimelineItem("1", "なぎ", "今日の打ち合わせはどこでしますか？", "10:20"))
        ui.setContent {
            CompositionLocalProvider(LocalChannelHashtags provides tags, LocalCachedTimelineImage provides { avatar }) {
                AndroidScreens(AndroidScreen.Conversation("c", "general", "", entries, input), dark, true,
                    dispatch = { action ->
                        when (action) {
                            is AndroidUiAction.TextChanged -> input = input.copy(text = action.text)
                            is AndroidUiAction.SelectInput -> input = input.copy(selection = action.range)
                            else -> Unit
                        }
                    }, photo = { _, _ -> })
            }
        }
        val field = ui.onNode(hasSetTextAction())
        field.performTextInput("担当は @mi")
        ui.waitUntil(5_000) { ui.onAllNodesWithText("@mika").fetchSemanticsNodes().isNotEmpty() }
        ui.onNodeWithText("@minato").assertIsDisplayed()
        if (width == null) {
            for (theme in listOf("light", "dark")) {
                ui.runOnIdle { dark = theme == "dark" }
                capture("composer-mention-$theme")
            }
        }
        field.performTextReplacement("担当は @minato @@mi")
        ui.waitUntil(5_000) { ui.onAllNodesWithText("@@mika").fetchSemanticsNodes().isNotEmpty() }
        ui.onNodeWithText("@@minato").assertDoesNotExist()
        ui.onNodeWithText("@mika").assertDoesNotExist()
        val warm = ui.onNodeWithText("@@mika")
        warm.assertIsDisplayed().assertWidthIsAtLeast(48.dp).assertHeightIsAtLeast(48.dp)
        if (width != null) {
            ui.onRoot().assertWidthIsEqualTo(width.dp)
            ui.runOnIdle { dark = width == 320 }
            capture("composer-mention-${width}dp")
        } else {
            for (theme in listOf("light", "dark")) {
                ui.runOnIdle { dark = theme == "dark" }
                capture("composer-warm-mention-$theme")
            }
        }
        warm.performClick()
        ui.runOnIdle {
            assertEquals("担当は @minato @@mika ", input.text)
            assertEquals(androidx.compose.ui.text.TextRange(input.text.length), input.selection)
        }
        if (width != null) return
        field.performTextReplacement("続きは#開")
        ui.waitUntil(5_000) { ui.onAllNodesWithText("#開発").fetchSemanticsNodes().isNotEmpty() }
        for (theme in listOf("light", "dark")) {
            ui.runOnIdle { dark = theme == "dark" }
            capture("composer-channel-$theme")
        }
        ui.onNodeWithText("#開発").performClick()
        ui.runOnIdle {
            assertEquals("続きは#開発 ", input.text)
            assertEquals(androidx.compose.ui.text.TextRange(input.text.length), input.selection)
        }
        ui.onNodeWithText("#開発相談").assertDoesNotExist()
    }

    @Test
    fun capturesConversationCardsAttachmentsAndMentions() {
        var dark by mutableStateOf(false)
        val actions = mutableListOf<EntryOperation>()
        val entry = TimelineItem(
            "exhibit", "はる", "@ao 展示の案内を共有します。", "12:05",
            mentionsCurrentUser = true,
            richContent = EntryRichContent(listOf(EntryCard(
                "展示の準備", "明日の展示に向けて準備ができました。",
                caption = "GitHub · 展示", badge = "完了", author = "展示ボット",
                fields = listOf(EntryCardField("ブランチ", "main", code = true), EntryCardField("チェック", "すべて成功")),
                accent = androidx.compose.ui.graphics.Color(0xff2eb886),
            ))),
            attachments = listOf("pdf" to "展示の案内.pdf"),
            canReact = true,
            reactions = listOf(TimelineReaction("👏", "👏", "3", false)),
        )
        ui.setContent {
            CompositionLocalProvider(LocalMentionUsernames provides setOf("ao")) {
                AndroidScreens(AndroidScreen.Conversation("dev", "開発", "", listOf(entry), InputState()),
                    dark, foreground = true, dispatch = {
                        if (it is AndroidUiAction.ActOnEntry) actions += it.operation
                    }, language = "ja") { _, _ -> }
            }
        }
        for (night in listOf(false, true)) {
            ui.runOnIdle { dark = night }
            capture("channel-cards-attachments-mention-${if (night) "dark" else "light"}")
        }
        val file = ui.onNodeWithText("展示の案内.pdf")
        val download = ui.onNodeWithContentDescription("展示の案内.pdf をダウンロード")
        check(file.getUnclippedBoundsInRoot().right <= download.getUnclippedBoundsInRoot().left)
        file.performClick()
        download.performClick()
        ui.runOnIdle { assertEquals(listOf(EntryOperation.AttachmentPreview, EntryOperation.Attachment), actions) }
    }

    @Test
    @Config(qualifiers = "ja-rJP-w400dp-h920dp-xhdpi")
    fun captureExpressiveSettings() {
        fun group(scope: String, vararg entries: SettingsEntry) = SettingsGroup(scope, entries.toList())
        val device = sampleSettingLabel("settings.scopeDevice")
        val account = sampleSettingLabel("settings.scopeAccount")
        val display = AndroidScreen.SettingsDetail(sampleSettingLabel("settings.display"), listOf(
            group(device,
                SettingsEntry.Destination("theme", sampleSettingLabel("theme.title"), sampleSettingLabel("android.settings.themeSystem")),
                SettingsEntry.Destination("language", sampleSettingLabel("language.title"), sampleSettingLabel("language.system")),
                SettingsEntry.Destination("navigation-tabs", sampleSettingLabel("androidTabs.title")),
                SettingsEntry.Toggle("swipe", sampleSettingLabel("settings.swipeReply"), false),
                SettingsEntry.Toggle("haptics", sampleSettingLabel("settings.operationHaptics"), true)),
            group(account, SettingsEntry.Destination("search-engine", sampleSettingLabel("search.engine"), "Google")),
        ), settingsId = "display")
        val theme = AndroidScreen.SettingsDetail(sampleSettingLabel("theme.title"), listOf(group("",
            SettingsEntry.Choice("theme:system", sampleSettingLabel("android.settings.themeSystem"), true),
            SettingsEntry.Choice("theme:light", sampleSettingLabel("theme.light"), false),
            SettingsEntry.Choice("theme:dark", sampleSettingLabel("theme.dark"), false),
        )), settingsId = "theme", scopeNote = device)
        val accountPage = AndroidScreen.SettingsDetail(sampleSettingLabel("settings.account"), listOf(
            group(account, SettingsEntry.Destination("public-profile", sampleSettingLabel("activitypubSettings.editProfile"),
                sampleSettingLabel("settings.audience"))),
            group(device, SettingsEntry.Action("logout", sampleSettingLabel("auth.logout"), UiIcon.Logout)),
        ), settingsId = "account")
        val top = AndroidScreen.Settings(sampleSettings())
        var screen by mutableStateOf<AndroidScreen>(top)
        var dark by mutableStateOf(false)
        ui.setContent {
            AndroidScreens(screen, dark, true, dispatch = {}, language = "ja") { _, _ -> }
        }
        for ((name, page) in listOf("top" to top, "display" to display, "theme" to theme, "account" to accountPage)) {
            for (night in listOf(false, true)) {
                ui.runOnIdle { screen = page; dark = night }
                val themeName = if (night) "dark" else "light"
                capture("settings-expressive-$name-$themeName")
                if (page == accountPage) {
                    ui.onNodeWithText(sampleSettingLabel("auth.logout")).performClick()
                    capture("settings-expressive-logout-confirm-$themeName", centeredDialog = true)
                    ui.onNodeWithText("キャンセル").performClick()
                }
            }
        }
    }

    @Test
    fun backupRestoreRowDimsItsTextAndIconWhileDisabled() {
        var enabled by mutableStateOf(true)
        var dark by mutableStateOf(false)
        var restores = 0
        val title = "バックアップの復元"
        ui.setContent {
            val colors = AndroidColors(dark)
            SettingsFrame("セキュリティと暗号化", colors, onBack = {}) {
                Box(Modifier.padding(SettingsDesign.inset)) {
                    SettingsActionRow(title, UiIcon.Download, colors, detail = "この端末", enabled = enabled) { restores++ }
                }
            }
        }
        val row = ui.onNodeWithText(title)
        val label = ui.onNodeWithText(title, useUnmergedTree = true)
        fun titleColor(): Color {
            val layouts = mutableListOf<TextLayoutResult>()
            label.performSemanticsAction(SemanticsActions.GetTextLayoutResult) { it(layouts) }
            return layouts.single().layoutInput.style.color
        }
        fun drawRow(): Bitmap {
            val bounds = row.fetchSemanticsNode().boundsInRoot
            return ui.runOnIdle {
                val view = ui.activity.findViewById<View>(android.R.id.content)
                Bitmap.createBitmap(bounds.width.toInt(), bounds.height.toInt(), Bitmap.Config.ARGB_8888).apply {
                    val canvas = Canvas(this)
                    canvas.translate(-bounds.left, -bounds.top)
                    view.draw(canvas)
                }
            }
        }
        for (night in listOf(false, true)) {
            ui.runOnIdle { dark = night; enabled = true }
            val colors = AndroidColors(night)
            val normalText = titleColor()
            row.assertIsEnabled()
            val normal = drawRow()
            val (x, y) = try {
                (normal.width * 3 / 4 until normal.width).firstNotNullOf { x ->
                    (0 until normal.height).firstOrNull { y -> normal.getPixel(x, y) == colors.secondary.toArgb() }
                        ?.let { y -> x to y }
                }
            } finally { normal.recycle() }
            row.performTouchInput { click() }
            ui.runOnIdle { enabled = false }
            row.assertIsNotEnabled()
            check(titleColor().alpha < normalText.alpha)
            val muted = drawRow()
            val icon = try { Color(muted.getPixel(x, y)) } finally { muted.recycle() }
            val background = colors.settingsSurface.luminance()
            check(kotlin.math.abs(icon.luminance() - background) <
                kotlin.math.abs(colors.secondary.luminance() - background))
            row.performTouchInput { click() }
            capture("settings-backup-restore-disabled-${if (night) "dark" else "light"}")
        }
        ui.runOnIdle { assertEquals(2, restores) }
    }

    @Test
    fun captureSettingsNavigationAndReducedMotion() {
        val settings = AndroidScreen.Settings(listOf(SettingsGroup("外観", listOf(SettingsEntry.Destination("theme", "テーマ", "ライト")))))
        val detail = AndroidScreen.SettingsDetail("テーマ", listOf(SettingsGroup("", listOf(
            SettingsEntry.Choice("light", "ライト", true), SettingsEntry.Choice("dark", "ダーク", false)))))
        var screen by mutableStateOf<AndroidScreen>(settings)
        var reduced by mutableStateOf(false)
        ui.setContent {
            AndroidScreens(screen, false, true, { action ->
                screen = if (action == AndroidUiAction.Back) settings else detail
            }, interaction = AndroidInteractionSettings(reducedMotion = reduced)) { _, _ -> }
        }
        ui.mainClock.autoAdvance = false
        try {
            capture("motion-00")
            ui.onNodeWithText("テーマ").performClick()
            for (frame in 1..14) {
                ui.mainClock.advanceTimeByFrame()
                capture("motion-" + frame.toString().padStart(2, '0'))
            }
            ui.onNodeWithText("ダーク").assertIsDisplayed()
            ui.runOnIdle { screen = settings }
            for (frame in 15..28) {
                ui.mainClock.advanceTimeByFrame()
                capture("motion-" + frame.toString().padStart(2, '0'))
            }
            ui.runOnIdle { reduced = true; screen = detail }
            // 時計を止めたまま、前のアニメーションが終了済みでも状態変更の通知を処理する。
            ui.waitForIdle()
            ui.mainClock.advanceTimeBy(32)
            ui.onNodeWithText("ダーク").assertIsDisplayed()
            ui.onNodeWithText("外観").assertDoesNotExist()
        } finally { ui.mainClock.autoAdvance = true }
    }

    @Test
    fun sheetControlOutlineContrastsWithBothSidesInEachTheme() {
        for (dark in listOf(false, true)) {
            val colors = AndroidColors(dark)
            val edge = colors.sheetControlBoundary.luminance()
            for (surface in listOf(colors.sheetSurface, colors.inputSurface, colors.quietSurface, colors.background)) {
                val fill = surface.luminance()
                val contrast = (maxOf(edge, fill) + 0.05f) / (minOf(edge, fill) + 0.05f)
                check(contrast >= 3f) { "dark=$dark surface=$surface contrast=$contrast" }
            }
        }
    }

    @Test
    fun retryingForwardEncryptionKeepsTheDestinationAndComment() {
        var dark by mutableStateOf(false)
        val channel = ChannelItem("dev", "開発")
        val item = TimelineItem("m1", "みずき", "元の投稿", "12:05", canForward = true)
        var comment by mutableStateOf("")
        var loaded by mutableStateOf(false)
        var submitted: String? = null
        ui.setContent {
            val colors = AndroidColors(dark)
            AndroidScreens(AndroidScreen.Thread("お知らせ", item, emptyList(), InputState()), dark, true, {}) { _, _ -> }
            val preview = if (loaded)
                ChannelLinkView.Message("", item.author, "12:05", "#お知らせ", ChannelLinkBody(item.body), null)
            else ChannelLinkView.Notice(UiIcon.CloudOff, "暗号化の状態を読み込めませんでした。") { loaded = true }
            ForwardConfirmation(channel, preview, comment, colors, busy = false, failed = false,
                length = comment.length, canSend = preview is ChannelLinkView.Message,
                change = { comment = it }, back = {}, submit = { submitted = comment })
        }
        ui.onAllNodes(hasSetTextAction()).onLast().performTextInput("確認をお願いします")
        ui.onNodeWithText("転送する").assertIsNotEnabled()
        ui.onNodeWithText("#お知らせ").assertDoesNotExist()
        capture("forward-encryption-error-light", bottomDialog = true)
        ui.runOnIdle { dark = true }
        ui.waitForIdle()
        capture("forward-encryption-error-dark", bottomDialog = true)
        ui.onNodeWithText("再試行").performClick()
        ui.onNodeWithText("再試行").assertDoesNotExist()
        ui.onNodeWithText("開発").assertExists()
        ui.onNodeWithText("#お知らせ").assertExists()
        ui.onAllNodes(hasSetTextAction()).onLast().performTextInput(" @@mika @minato")
        capture("forward-confirmation-dark", bottomDialog = true)
        ui.runOnIdle { dark = false }
        capture("forward-confirmation-light", bottomDialog = true)
        ui.onNodeWithText("転送する").assertIsEnabled().performClick()
        ui.runOnIdle { assertEquals("確認をお願いします @@mika @minato", submitted) }
    }

    @Test
    fun cachedShareDestinationCanBeSelectedAndCanceledDuringRestoration() {
        var choice by mutableStateOf<String?>(null)
        var canceled by mutableStateOf(false)
        ui.setContent {
            AndroidShell(null, false, {}) { colors ->
                HomePage(AndroidScreen.Home(emptyList()), colors, dispatch = {})
            }
            if (!canceled) CompositionLocalProvider(LocalNavigationTabs provides NavigationTabs(hidden = setOf(TopPage.Home))) {
                ShareDestinationSheet(
                    "ja", "展示会場はこちらです。", 0,
                    listOf(ChannelSection("参加中", listOf(ChannelItem("gallery", "展示準備")))),
                    AndroidColors(false), busy = choice != null, error = null, cancel = { canceled = true },
                    allowCancelWhileBusy = true,
                    select = { choice = it },
                )
            }
        }
        ui.onNode(hasText("ホーム") and hasAnyAncestor(hasTestTag("share-targets"))).assertIsDisplayed()
        val target = ui.onNodeWithText("展示準備")
        val bounds = target.fetchSemanticsNode().boundsInRoot
        target.performClick()
        ui.runOnIdle { assertEquals("gallery", choice) }
        assertEquals(bounds, target.fetchSemanticsNode().boundsInRoot)
        ui.onNodeWithContentDescription("閉じる").performClick()
        ui.onNodeWithTag("share-targets").assertDoesNotExist()
    }

    @Test
    fun forwardingReservesRoomForDestinationsAndAllowsCancelWhilePreparing() {
        var sections by mutableStateOf<List<ChannelSection>?>(null)
        var canceled = false
        var selected: String? = null
        ui.setContent {
            CompositionLocalProvider(LocalReducedMotion provides true) {
                ShareDestinationSheet("ja", "", 0, sections, AndroidColors(true), false, null,
                    { canceled = true }, forwarding = true, select = { selected = it })
            }
        }
        val empty = ui.onNodeWithText("転送できるチャンネルまたは DM がありません")
        val title = ui.onNodeWithText("転送先")
        val top = title.fetchSemanticsNode().positionInWindow.y
        empty.assertDoesNotExist()
        ui.onNodeWithContentDescription("閉じる").performClick()
        ui.runOnIdle {
            check(canceled)
            sections = listOf(ChannelSection("参加中", (1..24).map { ChannelItem("c$it", "展示チーム $it") }))
        }
        assertEquals(top, title.fetchSemanticsNode().positionInWindow.y, 1f)
        ui.onNodeWithText("展示チーム 1").assertIsDisplayed().performClick()
        ui.runOnIdle {
            assertEquals("c1", selected)
            sections = emptyList()
        }
        empty.assertIsDisplayed()
    }

    @Test
    fun systemBackFromForwardConfirmationShowsTheFullWidthDestinationListAgain() {
        val channels = listOf(ChannelItem("dev", "開発"), ChannelItem("design", "デザイン"))
        val sections = listOf(ChannelSection("参加中", channels))
        val preview = ChannelLinkView.Notice(UiIcon.Channels, "元の投稿")
        var destination by mutableStateOf<ChannelItem?>(null)
        ui.setContent {
            val state = remember { ShareDestinationListState() }
            val colors = AndroidColors(false)
            val selected = destination
            if (selected == null) {
                ShareDestinationSheet("ja", "", 0, sections, colors, false, null, {},
                    state = state, forwarding = true) { id -> destination = channels.first { it.id == id } }
            } else {
                ForwardConfirmation(selected, preview, "", colors, busy = false, failed = false,
                    length = 0, canSend = true, change = {}, back = { destination = null }, submit = {}, state = state)
            }
        }
        fun width() = ui.onNodeWithTag("share-targets").fetchSemanticsNode().boundsInRoot.width
        val fullWidth = width()
        ui.onNodeWithText("開発").performClick()
        ui.onNodeWithText("転送する").assertIsDisplayed()
        ui.runOnIdle { (ShadowDialog.getLatestDialog() as ComponentDialog).onBackPressedDispatcher.onBackPressed() }
        ui.onNodeWithText("転送する").assertDoesNotExist()
        assertEquals(fullWidth, width(), 1f)

        ui.onNodeWithText("開発").performClick()
        ui.onNodeWithText("転送する").assertIsDisplayed()
        ui.runOnIdle {
            val dispatcher = (ShadowDialog.getLatestDialog() as ComponentDialog).onBackPressedDispatcher
            dispatcher.dispatchOnBackStarted(BackEventCompat(0f, 0f, 0f, BackEventCompat.EDGE_LEFT))
            dispatcher.dispatchOnBackProgressed(BackEventCompat(100f, 0f, .8f, BackEventCompat.EDGE_LEFT))
        }
        ui.onNodeWithText("転送する").assertIsDisplayed()
        ui.runOnIdle { (ShadowDialog.getLatestDialog() as ComponentDialog).onBackPressedDispatcher.onBackPressed() }
        assertEquals(fullWidth, width(), 1f)
        ui.onNodeWithText("デザイン").assertIsDisplayed().performClick()
        ui.onNodeWithText("転送する").assertIsDisplayed()
        ui.runOnIdle { assertEquals("design", destination?.id) }
    }

    @Test
    fun shareSearchSurvivesConnectingWithTheSameAccount() {
        var connected by mutableStateOf(false)
        var selected: String? = null
        val sections = listOf(
            ChannelSection("参加中", listOf(ChannelItem("gallery", "展示準備"))),
            ChannelSection("ダイレクトメッセージ", (1..12).map {
                ChannelItem("dm$it", "はる $it", direct = true, handle = "@haru$it")
            }),
        )
        ui.setContent {
            val state = remember { ShareDestinationListState() }
            key(connected) {
                val source = if (connected) "connected" else "restoring"
                val destinations = if (connected) listOf(
                    sections[0],
                    sections[1].copy(channels = sections[1].channels.takeLast(5)),
                ) else sections
                ShareDestinationSheet("ja", "展示会場はこちらです。", 0, destinations, AndroidColors(false),
                    false, null, {}, state = state, select = { selected = "$source:$it" })
            }
        }
        ui.onNodeWithText("DM").assertHeightIsAtLeast(48.dp).assertWidthIsAtLeast(48.dp)
            .performTouchInput { click(topCenter + Offset(0f, 1f)) }
        val field = ui.onNodeWithTag("share-search")
        field.performTextInput("@haru1")
        ui.onNodeWithText("@haru12").assertIsDisplayed()
        val top = field.assertIsFocused().fetchSemanticsNode().positionInWindow.y
        ui.mainClock.autoAdvance = false
        try {
            ui.runOnIdle { androidx.compose.runtime.snapshots.Snapshot.withMutableSnapshot { connected = true } }
            repeat(4) {
                ui.mainClock.advanceTimeByFrame()
                field.assertIsFocused()
                assertEquals(top, field.fetchSemanticsNode().positionInWindow.y, 1f)
            }
        } finally {
            ui.mainClock.autoAdvance = true
        }
        ui.onNodeWithText("@haru12").assertIsDisplayed().performClick()
        ui.runOnIdle { assertEquals("connected:dm12", selected) }
        ui.onNodeWithText("展示準備").assertDoesNotExist()
    }

    @Test
    fun shareWithoutAnAccountCanBeCanceled() {
        var canceled by mutableStateOf(false)
        ui.setContent {
            if (!canceled) {
                ShareDestinationSheet("ja", "展示会場はこちらです。", 0, emptyList(), AndroidColors(false),
                    false, null, { canceled = true }, allowSelection = false, select = { error("No account") })
            }
        }
        ui.onNodeWithText("ホーム").assertDoesNotExist()
        ui.onNodeWithContentDescription("閉じる").performClick()
        ui.onNodeWithTag("share-targets").assertDoesNotExist()
    }

    @Test
    fun shareSearchStaysAvailableAtTheEndOfALargeList() {
        val sections = listOf(
            ChannelSection("参加中", (1..120).map { ChannelItem("c$it", listOf("お知らせ", "会場設営", "受付", "広報", "作品搬入").getOrNull(it - 1) ?: "展示チーム $it") }),
            ChannelSection("ダイレクトメッセージ", (1..80).map {
                if (it == 8 || it == 80) ChannelItem("dm$it", "はる", direct = true, handle = "@haru$it")
                else ChannelItem("dm$it", "メンバー $it", direct = true, handle = "@member$it")
            }),
        )
        var selected: String? = null
        var dark by mutableStateOf(false)
        ui.setContent {
            ShareDestinationSheet("ja", "週末の展示会場はこちらです。", 0, sections, AndroidColors(dark), false, null, {},
                select = { selected = it })
        }
        capture("share-many-destinations", bottomDialog = true)
        ui.onNodeWithTag("share-targets").performScrollToKey("channel-dm80")
        ui.onNodeWithText("@haru80").assertIsDisplayed()
        val search = ui.onNodeWithTag("share-search").assertIsDisplayed()
        capture("share-list-end", bottomDialog = true)
        ui.onNodeWithText("DM").performClick()
        ui.onNodeWithText("@member1").assertIsDisplayed()
        ui.onNodeWithText("ホーム").assertDoesNotExist()
        search.performTextInput("@HARU8")
        ui.onNodeWithText("@haru8").assertIsDisplayed()
        capture("share-destination-results", bottomDialog = true)
        ui.runOnIdle { dark = true }
        capture("share-destination-results-dark", bottomDialog = true)
        ui.runOnIdle { dark = false }
        ui.onNodeWithText("@haru80").performClick()
        ui.runOnIdle { assertEquals("dm80", selected) }
        search.performTextReplacement("見つからない宛先")
        ui.onNodeWithText("共有先が見つかりません").assertIsDisplayed()
        ui.onNodeWithContentDescription("検索をクリア")
            .assertWidthIsEqualTo(48.dp).assertHeightIsEqualTo(48.dp).performClick()
        ui.onNodeWithText("すべて").performClick()
        ui.onNodeWithText("ホーム").assertIsDisplayed()
    }

    @Test
    fun channelCachedHistoryWithOlderUnread() {
        var dark by mutableStateOf(false)
        val entries = listOf(
            TimelineItem("m1", "はる", "今日のテスト結果を共有します。", "14:20"),
            TimelineItem("m2", "あおい", "確認しました。夕方のミーティングで話しましょう。", "14:22"),
            TimelineItem("m3", "はる", "了解です。議事録に追記しておきます。", "14:24"),
        )
        val live = AndroidScreen.Conversation(
            "dev", "開発", "", entries, InputState(),
            historyReady = true, unreadHistoryIncomplete = true, jumpToUnread = {},
        )
        var screen by mutableStateOf(live)
        ui.setContent { AndroidScreens(screen, dark, true, {}) { _, _ -> } }
        ui.onNodeWithText("未読へ移動").assertIsDisplayed()
        ui.onNodeWithTag("conversation-timeline").assertIsDisplayed()
        capture("channel-cached-history-light")
        ui.runOnIdle { dark = true }
        capture("channel-cached-history-dark")
        ui.runOnIdle {
            dark = false
            screen = live.copy(
                entries = entries.map { if (it.id == "m2") it.copy(unreadDivider = "新着メッセージ") else it },
                historicalWindow = true, hideComposer = true, focusMessage = "m2", focusRequest = "unread:1",
                jumpToUnread = null, returnToLatest = { screen = live },
            )
        }
        ui.onNodeWithText("最新のメッセージへ").assertIsDisplayed()
        capture("channel-unread-window")
    }

    private fun galleryMap(): ImageBitmap {
        val bitmap = Bitmap.createBitmap(420, 236, Bitmap.Config.ARGB_8888)
        bitmap.eraseColor(0xffe9e2cb.toInt())
        val canvas = Canvas(bitmap)
        val paint = Paint(Paint.ANTI_ALIAS_FLAG)
        paint.color = 0xff9ebc98.toInt()
        canvas.drawRoundRect(26f, 24f, 168f, 116f, 10f, 10f, paint)
        paint.color = 0xff86b6c5.toInt()
        paint.strokeWidth = 31f
        canvas.drawLine(300f, -20f, 205f, 255f, paint)
        paint.color = android.graphics.Color.WHITE
        paint.strokeWidth = 14f
        canvas.drawLine(0f, 192f, 420f, 64f, paint)
        canvas.drawLine(45f, 0f, 143f, 236f, paint)
        paint.color = 0xffa84030.toInt()
        canvas.drawCircle(259f, 114f, 15f, paint)
        paint.color = android.graphics.Color.WHITE
        canvas.drawCircle(259f, 114f, 5f, paint)
        return bitmap.asImageBitmap()
    }

    @Test
    fun recoveryFieldMasksInputAndRespectsDisabledState() {
        var value by mutableStateOf("")
        var enabled by mutableStateOf(true)
        ui.setContent { RecoveryKeyField("リカバリーキー", value, enabled, AndroidColors(false)) { value = it } }
        val field = ui.onNodeWithContentDescription("リカバリーキー")
        field.assert(SemanticsMatcher.keyIsDefined(SemanticsProperties.Password))
        field.performTextInput("sample")
        ui.runOnIdle { assertEquals("sample", value); enabled = false }
        field.assertIsNotEnabled()
    }

    @Test
    fun minimizedCallShowsMuteIssuesAndCanBeReopened() {
        val active = AndroidScreen.Call("はる", incoming = false, active = true, status = "通話中")
        var call by mutableStateOf(active)
        var dark by mutableStateOf(false)
        var expanded by mutableStateOf(false)
        ui.setContent {
            Column {
                if (!expanded) MinimizedCallBar(call, AndroidColors(dark)) { expanded = true }
                AndroidScreens(AndroidScreen.Directory("ユーザーを検索", "", emptyList()),
                    dark, foreground = true, dispatch = {}, photo = { _, _ -> })
            }
        }
        val failed = "ミュートを切り替えられませんでした"
        val unconfirmed = "ミュートの状態を確認できません"
        for (night in listOf(false, true)) {
            val theme = if (night) "dark" else "light"
            ui.runOnIdle { dark = night; call = active.copy(muteFailed = true) }
            ui.onNodeWithText("通話中").assertIsDisplayed()
            assertCallLabelFullyVisible(failed)
            capture("call-minimized-mute-failed-$theme")

            ui.runOnIdle { call = active.copy(muteUnconfirmed = true) }
            ui.onNodeWithText(failed).assertDoesNotExist()
            assertCallLabelFullyVisible(unconfirmed)
            capture("call-minimized-mute-unconfirmed-$theme")

            ui.runOnIdle { call = active }
            ui.onNodeWithText(unconfirmed).assertDoesNotExist()
        }
        ui.onNodeWithContentDescription("通話を開く").performClick()
        ui.runOnIdle { check(expanded) }
    }

    @Test
    fun capturesChannelCallAndSharedConnectionSheet() {
        var channel by mutableStateOf(true)
        var selection by mutableStateOf<AndroidUiAction?>(null)
        val watches = mutableListOf<Boolean>()
        // 架空の値。IP・URL は持たない（通信状況には出さない）。
        val stats = CallPeerStats("connected", "connected", "relay", 182.0, .012, 9.4, 31.6, 29.8)
        ui.setContent {
            val call = AndroidScreen.Call(
                if (channel) "雑談" else "はる", incoming = false, active = true, minimize = true,
                participantCount = 2.takeIf { channel }, channelRoom = channel,
                connection = CallConnection(true, listOf(CallPeer("はる", "connected", muted = channel, stats = stats)),
                    micTrackState = "live", heartbeatAgeSeconds = 4, heartbeatFailures = 1,
                    iceServerKinds = listOf("stun", "turn", "turns")),
                invites = CallInvites(listOf(CallInviteOption("aki", "あき")), listOf(CallInviteOption("mizu", "みずき")), 4, false, false)
                    .takeIf { channel },
            )
            CallPage(call, AndroidColors(dark = !channel), motion = false, remoteAudioLevel = { 0f },
                dispatch = { if (it is AndroidUiAction.WatchCallDiagnostics) watches += it.on else selection = it })
        }
        ui.onNodeWithText("2人が参加中").assertIsDisplayed()
        ui.onNodeWithText("通信状況").assertDoesNotExist()
        ui.onNodeWithText("メンバーを招待").assertDoesNotExist()
        ui.onNodeWithText("ミュート").assertIsDisplayed()
        ui.onNodeWithText("スピーカー").assertIsDisplayed()
        ui.onNodeWithText("通話を終了").assertIsDisplayed()
        capture("channel-call-light")
        ui.onNodeWithContentDescription("その他の操作").performClick()
        captureMenu("channel-call-menu-light")
        ui.onNodeWithText("通信状況").performClick()
        ui.onNodeWithText("通話サーバー").assertIsDisplayed()
        ui.onNodeWithText("4s").assertIsDisplayed()
        ui.onNodeWithText("STUN, TURN, TURNS").assertIsDisplayed()
        ui.onNodeWithText("はる · ミュート中").assertIsDisplayed()
        ui.onNodeWithText("やや不安定").assertIsDisplayed()
        ui.onNodeWithTag("call-connection-sheet").performScrollToNode(hasText("30 kbps"))
        ui.onNodeWithText("relay").assertIsDisplayed()
        ui.onNodeWithText("182 ms").assertIsDisplayed()
        ui.onNodeWithText("1.2%").assertIsDisplayed()
        ui.onNodeWithText("32 kbps").assertIsDisplayed()
        ui.runOnIdle { assertEquals(listOf(true), watches) }
        capture("channel-call-connection-light", bottomDialog = true)
        ui.onNodeWithContentDescription("閉じる").performClick()
        ui.runOnIdle { assertEquals(listOf(true, false), watches) }
        ui.onNodeWithContentDescription("その他の操作").performClick()
        ui.onNodeWithText("メンバーを招待").performClick()
        ui.onNodeWithText("あき").performClick()
        ui.runOnIdle { assertEquals(AndroidUiAction.InviteToCall("aki"), selection) }
        capture("channel-call-invite-light", bottomDialog = true)
        ui.onNodeWithContentDescription("招待を取り消す")
            .assertWidthIsEqualTo(48.dp).assertHeightIsEqualTo(48.dp).performClick()
        ui.runOnIdle { assertEquals(AndroidUiAction.CancelCallInvite("mizu"), selection) }
        ui.onNodeWithContentDescription("閉じる").performClick()
        ui.onNodeWithContentDescription("その他の操作").performClick()
        ui.onNodeWithText("通話画面をしまう").performClick()
        ui.runOnIdle {
            assertEquals(AndroidUiAction.MinimizeCall, selection)
            channel = false
        }
        ui.onNodeWithContentDescription("その他の操作").performClick()
        ui.onNodeWithText("メンバーを招待").assertDoesNotExist()
        ui.onNodeWithText("通信状況").performClick()
        ui.onNodeWithText("通話サーバー").assertIsDisplayed()
        capture("dm-call-connection-dark", bottomDialog = true)
    }

    // WebView が描く映像は固定フレームに置き換え、実際の全画面ダイアログを撮る。
    @Test
    @Config(qualifiers = "ja-rJP-w760dp-h360dp-land-xhdpi")
    fun captureFullscreenVideoCall() {
        ui.setContent {
            CallPage(
                AndroidScreen.Call("雑談", incoming = false, active = true, videoFullscreen = true, video = {
                    Column(Modifier.fillMaxSize().background(Color(0xff213753)).padding(32.dp)) {
                        Text("週次ミーティング", color = Color.White, fontSize = 24.sp)
                        Text("今週の進捗", color = Color.White, fontSize = 16.sp)
                        listOf(0.8f, 0.6f, 0.9f).forEach { progress ->
                            Spacer(Modifier.height(16.dp))
                            Box(Modifier.fillMaxWidth(progress).height(24.dp).background(Color(0xff82c8ff)))
                        }
                    }
                }),
                AndroidColors(false), motion = false, remoteAudioLevel = { 0f }, dispatch = {},
            )
        }
        val frame = ui.onNodeWithTag("call-video-fullscreen").assertIsDisplayed().getUnclippedBoundsInRoot()
        check(frame.right - frame.left > frame.bottom - frame.top) { "全画面の映像が横向きになっていません: $frame" }
        ui.onNodeWithText("週次ミーティング").assertIsDisplayed()
        capture("call-video-fullscreen-landscape", withSheet = true)
    }

    @Test
    fun capturesChannelIncomingCallWithCallerAndRoom() {
        ui.setContent {
            CallPage(AndroidScreen.Call("はる", incoming = true, hasUser = true, incomingChannel = "雑談"),
                AndroidColors(dark = true), motion = false, remoteAudioLevel = { 0f }, dispatch = {})
        }
        ui.onNodeWithText("#雑談").assertIsDisplayed()
        ui.onNodeWithText("はる さんが通話に招待しています").assertIsDisplayed()
        ui.onNodeWithText("応答").assertIsDisplayed()
        capture("channel-call-incoming-dark")
    }

    @Test
    @Config(qualifiers = "ja-rJP-w600dp-h300dp-land-xhdpi")
    fun shortVoiceCallsShowIdentityAndStatusOnTheFirstScreen() {
        var dark by mutableStateOf(false)
        val incoming = AndroidScreen.Call("はる", incoming = true, hasUser = true)
        val outgoing = incoming.copy(incoming = false, minimize = true)
        val active = outgoing.copy(active = true, muted = true, speaker = true, pictureInPicture = true,
            connectedAt = TestTimeSource().markNow() - 84.seconds)
        var call by mutableStateOf(incoming)
        ui.setContent {
            CallPage(call, AndroidColors(dark), motion = false, remoteAudioLevel = { 0f }, dispatch = {})
        }
        for (night in listOf(false, true)) {
            val theme = if (night) "dark" else "light"
            ui.runOnIdle { dark = night; call = incoming }
            listOf("はる", "着信中", "応答", "拒否").forEach(::assertCallLabelFullyVisible)
            capture("call-incoming-short-$theme")

            ui.runOnIdle { call = outgoing }
            listOf("はる", "呼出中", "スピーカー", "ミュート", "通話を終了").forEach(::assertCallLabelFullyVisible)
            capture("call-outgoing-short-$theme")

            ui.runOnIdle { call = active }
            listOf("はる", "通話中", "01:24", "通話を終了").forEach(::assertCallLabelFullyVisible)
            capture("call-active-short-$theme")
        }
    }

    @Test
    @Config(qualifiers = "ja-rJP-w600dp-h300dp-land-xhdpi")
    fun shortVideoCallShowsIdentityAndElapsedTime() {
        ui.setContent {
            CallPage(AndroidScreen.Call("はる", incoming = false, active = true, minimize = true,
                connectedAt = TestTimeSource().markNow() - 84.seconds,
                video = { Box(Modifier.fillMaxSize()) }), AndroidColors(dark = false),
                motion = false, remoteAudioLevel = { 0f }, dispatch = {})
        }
        listOf("はる", "通話中", "01:24", "通話を終了").forEach(::assertCallLabelFullyVisible)
        ui.onNodeWithTag("call-video").assertIsDisplayed()
    }

    private fun assertCallLabelFullyVisible(label: String) {
        val node = ui.onNodeWithText(label).assertIsDisplayed()
        assertEquals(label, node.getUnclippedBoundsInRoot(), node.getBoundsInRoot())
    }

    @Test
    fun capturesPendingAndUnconfirmedAudioControls() {
        var dark by mutableStateOf(false)
        var pending by mutableStateOf(true)
        ui.setContent {
            CallPage(AndroidScreen.Call("はる", incoming = false, hasUser = true, minimize = true,
                mutePending = pending, speakerPending = pending, muteUnconfirmed = !pending, speakerFailed = !pending),
                AndroidColors(dark), motion = false, remoteAudioLevel = { 0f }, dispatch = {})
        }
        for (night in listOf(false, true)) {
            ui.runOnIdle { dark = night; pending = true }
            ui.onNodeWithText("ミュート").assertIsOff().assertIsNotEnabled()
            ui.onNodeWithText("スピーカー").assertIsOff().assertIsNotEnabled()
            capture("call-audio-pending-${if (night) "dark" else "light"}")
            ui.runOnIdle { pending = false }
            ui.onNodeWithText("ミュート").assert(SemanticsMatcher.keyNotDefined(SemanticsProperties.ToggleableState))
            ui.onNodeWithText("ミュートの状態を確認できません").assertIsDisplayed()
            ui.onNodeWithText("音声の出力先を切り替えられませんでした").assertIsDisplayed()
            capture("call-audio-unconfirmed-${if (night) "dark" else "light"}")
        }
    }

    @Test
    @Config(qualifiers = "ja-rJP-w320dp-h640dp-xhdpi")
    fun outgoingCallControlsFitNarrowWidthWithLargeText() = checkOutgoingCallControls(320, 1.8f, dark = true)

    @Test
    @Config(qualifiers = "ja-rJP-w600dp-h760dp-xhdpi")
    fun outgoingCallControlsStayCenteredOnWideScreens() = checkOutgoingCallControls(600, 1f, dark = false)

    private fun checkOutgoingCallControls(widthDp: Int, fontScale: Float, dark: Boolean) {
        RuntimeEnvironment.setFontScale(fontScale)
        val actions = mutableListOf<AndroidUiAction>()
        ui.setContent {
            assertEquals(fontScale, LocalDensity.current.fontScale, 0.001f)
            CallPage(AndroidScreen.Call("はる", incoming = false, hasUser = true, minimize = true),
                AndroidColors(dark), motion = false, remoteAudioLevel = { 0f }, dispatch = { actions += it })
        }
        val speaker = ui.onNodeWithText("スピーカー").assertIsDisplayed().assertWidthIsAtLeast(48.dp).assertHeightIsAtLeast(48.dp)
        val mute = ui.onNodeWithText("ミュート").assertIsDisplayed().assertWidthIsAtLeast(48.dp).assertHeightIsAtLeast(48.dp)
        val hangUp = ui.onNodeWithText("通話を終了").assertIsDisplayed().assertHeightIsAtLeast(48.dp)
        val root = ui.onRoot().getUnclippedBoundsInRoot()
        val end = hangUp.getUnclippedBoundsInRoot()
        assertEquals(widthDp.dp, root.right - root.left)
        assertEquals((end.left - root.left).value, (root.right - end.right).value, 1f)
        check(!speaker.fetchSemanticsNode().touchBoundsInRoot.overlaps(mute.fetchSemanticsNode().touchBoundsInRoot))
        speaker.performClick()
        mute.performClick()
        hangUp.performClick()
        ui.runOnIdle { assertEquals(listOf(AndroidUiAction.SpeakerCall, AndroidUiAction.MuteCall, AndroidUiAction.HangUp), actions) }
        capture("call-outgoing-${widthDp}dp-${if (dark) "dark" else "light"}")
    }

    @Test
    fun threadHeaderActionsAndArchivedNotices() {
        val root = TimelineItem("root", "はる", "リリースノートの下書きを共有しました。", "12:00")
        val reply = TimelineItem("reply-1", "あおい", "確認しました。2 点だけコメントしました。", "12:01")
        var openedSetting by mutableStateOf<String?>(null)
        var screen by mutableStateOf(
            AndroidScreen.Thread(
                "開発", root, listOf(reply), InputState(),
                headerAction = ThreadHeaderAction("thread-join", "参加する"),
            ),
        )
        var dark by mutableStateOf(false)
        ui.setContent {
            AndroidScreens(screen, dark, true, dispatch = { action ->
                if (action is AndroidUiAction.OpenSetting) openedSetting = action.id
            }) { _, _ -> }
        }

        // Open × 未参加: ヘッダー「参加する」+ 通常入力欄
        ui.onNodeWithTag("thread-header-action").assertIsDisplayed().performClick()
        ui.runOnIdle { assertEquals("thread-join", openedSetting) }
        capture("thread-open-not-joined-light")
        dark = true
        capture("thread-open-not-joined-dark")

        // アーカイブ済み × 参加済み: ヘッダー「再Open」+ 注記
        dark = false
        openedSetting = null
        screen = AndroidScreen.Thread(
            "開発", root, listOf(reply),
            InputState(notices = listOf("送信すると再Openします。")),
            headerAction = ThreadHeaderAction("thread-unarchive", "再Open"),
        )
        ui.onNodeWithText("送信すると再Openします。").assertIsDisplayed()
        ui.onNodeWithTag("thread-header-action").assertIsDisplayed().performClick()
        ui.runOnIdle { assertEquals("thread-unarchive", openedSetting) }
        capture("thread-archived-joined-light")
        dark = true
        capture("thread-archived-joined-dark")

        // アーカイブ済み × 未参加: ヘッダー「再Openして参加」1ボタン + 注記
        dark = false
        openedSetting = null
        screen = AndroidScreen.Thread(
            "開発", root, listOf(reply),
            InputState(notices = listOf("送信すると再Openして参加します。")),
            headerAction = ThreadHeaderAction("thread-reopen-and-join", "再Openして参加"),
        )
        ui.onNodeWithText("送信すると再Openして参加します。").assertIsDisplayed()
        ui.onNodeWithTag("thread-header-action").assertIsDisplayed().performClick()
        ui.runOnIdle { assertEquals("thread-reopen-and-join", openedSetting) }
        capture("thread-archived-not-joined-light")
        dark = true
        capture("thread-archived-not-joined-dark")

        // アーカイブ済み × 再Open不可: 静的「アーカイブ済み」表記 + 入力無効
        dark = false
        screen = AndroidScreen.Thread(
            "開発", root, listOf(reply),
            InputState(canSend = false, notices = listOf("このスレッドはアーカイブされています。")),
            archivedBadge = true,
        )
        ui.onNodeWithTag("thread-archived-badge").assertIsDisplayed()
        ui.onNodeWithTag("thread-header-action").assertDoesNotExist()
        capture("thread-archived-readonly-light")
    }

    private fun captureMenu(name: String) {
        ui.runOnIdle {
            val popup = android.view.inspector.WindowInspector.getGlobalWindowViews().last { it.javaClass.simpleName == "PopupLayout" }
            val bitmap = Bitmap.createBitmap(popup.width, popup.height, Bitmap.Config.ARGB_8888)
            try {
                popup.draw(Canvas(bitmap))
                val out = File("build/reports/android-ui").apply { mkdirs() }
                out.resolve("$name.png").outputStream().use { check(bitmap.compress(Bitmap.CompressFormat.PNG, 100, it)) }
            } finally { bitmap.recycle() }
        }
    }

    @Test
    @Config(qualifiers = "ja-rJP-w400dp-h920dp-xhdpi")
    fun keywordSettings() = keywordSamples(400, 1f)

    @Test
    @Config(qualifiers = "ja-rJP-w320dp-h900dp-xhdpi")
    fun keywordSettingsNarrow() = keywordSamples(320, 1.5f)

    @Test
    @Config(qualifiers = "ja-rJP-w600dp-h920dp-xhdpi")
    fun keywordSettingsTablet() = keywordSamples(600, 1f)

    private fun keywordSamples(width: Int, scale: Float) {
        val normal = KeywordSettings(entries = listOf(
            NotificationKeyword("勉強会", false), NotificationKeyword("リリース", true)))
        var state by mutableStateOf(normal)
        var dark by mutableStateOf(false)
        val sent = mutableListOf<KeywordAction>()
        ui.setContent {
            val density = LocalDensity.current
            CompositionLocalProvider(LocalDensity provides androidx.compose.ui.unit.Density(density.density, scale)) {
                AndroidScreens(notificationKeywordSettings(state, ::sampleSettingLabel), dark, true,
                    dispatch = { if (it is AndroidUiAction.EditKeywords) sent += it.action }, language = "ja") { _, _ -> }
            }
        }
        val cases = buildMap {
            put("list", normal)
            if (width == 400) {
                put("loading", KeywordSettings(busy = true))
                put("empty", KeywordSettings(entries = emptyList()))
                put("error", KeywordSettings(failed = true))
                put("offline", normal.copy(online = false))
                put("draft", normal.copy(draft = NotificationKeyword("Zoo2", true)))
                put("duplicate", normal.copy(draft = NotificationKeyword(" 勉強会 ", false)))
            }
        }
        for ((name, value) in cases) for (night in listOf(false, true)) {
            ui.runOnIdle { state = value; dark = night }
            capture("settings-keywords-$width-$name-${if (night) "dark" else "light"}")
        }
        ui.runOnIdle { state = normal }
        ui.onNodeWithContentDescription("端末通知").performScrollTo().assertIsOn()
        ui.onNodeWithContentDescription("リリース · 端末通知").performScrollTo().assertIsOff()
        ui.onNodeWithContentDescription("勉強会 · 端末通知").performScrollTo().assertIsOn()
            .assertHeightIsAtLeast(48.dp).performClick()
        ui.onNodeWithContentDescription("リリース · 削除").performScrollTo().assertHeightIsAtLeast(48.dp).performClick()
        ui.runOnIdle {
            assertEquals(listOf(
                KeywordAction.Save(zoo.KeywordChange.SetDelivery(NotificationKeyword("勉強会", true))),
                KeywordAction.Save(zoo.KeywordChange.Remove("リリース")),
            ), sent)
        }
    }

    private fun capture(
        name: String, withSheet: Boolean = false, bottomDialog: Boolean = false, centeredDialog: Boolean = false,
    ) {
        if (!name.startsWith("motion-")) ui.recordControlBounds(name)
        ui.runOnIdle {
            val view = ui.activity.findViewById<View>(android.R.id.content)
            val bitmap = Bitmap.createBitmap(view.width, view.height, Bitmap.Config.ARGB_8888)
            try {
                val canvas = Canvas(bitmap)
                view.draw(canvas)
                if (withSheet || bottomDialog || centeredDialog) {
                    val window = checkNotNull(ShadowDialog.getLatestDialog()?.window)
                    val dialog = window.decorView
                    if (centeredDialog) {
                        canvas.drawColor(android.graphics.Color.argb((window.attributes.dimAmount * 255f).toInt(), 0, 0, 0))
                        canvas.translate((view.width - dialog.width) / 2f, (view.height - dialog.height) / 2f)
                    } else if (bottomDialog) {
                        // Robolectric exposes dialog decor before WindowManager positions it.
                        canvas.translate((view.width - dialog.width) / 2f, (view.height - dialog.height).toFloat())
                    } else {
                        val location = IntArray(2)
                        dialog.getLocationOnScreen(location)
                        canvas.translate(location[0].toFloat(), location[1].toFloat())
                    }
                    dialog.draw(canvas)
                }
                val out = File("build/reports/android-ui").apply { mkdirs() }
                out.resolve("$name.png").outputStream().use {
                    check(bitmap.compress(Bitmap.CompressFormat.PNG, 100, it))
                }
            } finally { bitmap.recycle() }
        }
    }
}

internal fun sampleAvatar(background: Int = 0xffd6e9df.toInt(), foreground: Int = 0xff38594b.toInt()) = Bitmap.createBitmap(128, 128, Bitmap.Config.ARGB_8888).apply {
    eraseColor(background)
    val canvas = Canvas(this)
    val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = foreground }
    canvas.drawCircle(64f, 48f, 24f, paint)
    canvas.drawOval(22f, 77f, 106f, 160f, paint)
}.asImageBitmap()
