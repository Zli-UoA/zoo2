package zoo.android

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Paint
import androidx.activity.BackEventCompat
import androidx.activity.ComponentActivity
import androidx.activity.compose.PredictiveBackHandler
import androidx.activity.compose.setContent
import androidx.compose.animation.core.tween
import androidx.compose.runtime.*
import androidx.compose.ui.graphics.asImageBitmap
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import zoo.GlobalSearchType
import zoo.android.ui.*

/** 固定データで、一覧から詳細へ進む操作と端末の戻る操作を撮影する。 */
internal fun ComponentActivity.showMotionSample(dark: Boolean) {
    val reviewMotion = intent.getBooleanExtra("reviewMotion", false)
    val picture = Bitmap.createBitmap(960, 640, Bitmap.Config.ARGB_8888).apply {
        val canvas = Canvas(this)
        canvas.drawColor(android.graphics.Color.rgb(22, 53, 83))
        val paint = Paint(Paint.ANTI_ALIAS_FLAG)
        paint.color = android.graphics.Color.rgb(255, 210, 101)
        canvas.drawCircle(666f, 232f, 112f, paint)
        paint.color = android.graphics.Color.rgb(67, 143, 145)
        canvas.drawOval(-90f, 360f, 830f, 870f, paint)
        paint.color = android.graphics.Color.rgb(23, 102, 112)
        canvas.drawOval(310f, 412f, 1160f, 850f, paint)
    }.asImageBitmap()
    val media = TimelineMedia("poster", "展示ポスター", TimelineMediaKind.Image,
        imageAspectRatio = 1.5f, localImage = picture)
    val post = TimelineItem("poster", "はる", "秋の展示ポスターができました。受付にも掲示します。", "10:24",
        media = listOf(media), canReact = true, replyCount = 1)
    val reply = TimelineItem("reply", "あおい", "入口にも一枚置いておきます。", "10:31")
    val message = TimelineItem("message", "みずき", "受付の設営は土曜日の朝から始めます。", "11:04", replyCount = 1)
    val room = ChannelItem("exhibit", "展示準備", unread = true)
    val notices = listOf(InboxItem("note", listOf(InboxActor("aoi", "あおい")), "投稿に返信しました",
        reply.body, reply.time, true, target = "/post"))
    setContent {
        val navigation = remember { NavigationHistory() }
        var selection by remember { mutableStateOf<TimelineMediaSelection?>(null) }
        var draft by remember { mutableStateOf("") }
        var emoji by remember { mutableStateOf(false) }
        val reduced = android.provider.Settings.Global.getFloat(
            contentResolver, android.provider.Settings.Global.ANIMATOR_DURATION_SCALE, 1f,
        ) == 0f
        val input = InputState(text = draft)
        val parent = when (navigation.previous?.path) {
            "/notifications" -> TopPage.Notifications
            "/search" -> TopPage.Search
            else -> TopPage.Home
        }
        fun page(path: String): AndroidScreen = when (path) {
            "/" -> AndroidScreen.Channels(listOf(ChannelSection("参加中", listOf(room, ChannelItem("venue", "会場案内")))))
            "/search" -> AndroidScreen.Search(SearchScreenState("設営", "設営", GlobalSearchType.All,
                results = listOf(SearchResultItem(message.id, message.author, message.body, message.time, room.title)), loaded = true))
            "/notifications" -> AndroidScreen.Notifications(notices)
            "/bubble" -> AndroidScreen.Bubble(listOf(reply), input, listOf("あおい"))
            "/settings" -> AndroidScreen.Settings(if (reviewMotion) listOf(SettingsGroup("個人設定",
                listOf(SettingsEntry.Destination("display", "表示")))) else emptyList())
            "/settings-display" -> AndroidScreen.SettingsDetail("表示", listOf(SettingsGroup("画面",
                listOf(SettingsEntry.Destination("theme", "テーマ")))), settingsId = "display")
            "/settings-theme" -> AndroidScreen.SettingsDetail("テーマ", listOf(SettingsGroup("表示モード",
                listOf(SettingsEntry.Choice("light", "ライト", !dark), SettingsEntry.Choice("dark", "ダーク", dark)))),
                settingsId = "theme")
            "/post" -> AndroidScreen.Post(post, listOf(reply), input, parent = parent)
            "/conversation" -> AndroidScreen.Conversation(room.id, room.title, "", listOf(reply, message), input)
            "/thread" -> AndroidScreen.Thread(room.title, message, listOf(reply), input)
            "/compose" -> AndroidScreen.NewPost(input, emptyList(), false)
            else -> AndroidScreen.Home(listOf(post, reply), timeline = "home")
        }
        val screen = page(navigation.current.path)
        val gesture = remember { BackGesture() }
        val scope = rememberCoroutineScope()
        PredictiveBackHandler(navigation.canGoBack && selection == null && !emoji) { events ->
            try {
                events.collect { event ->
                    val direction = if (event.swipeEdge == BackEventCompat.EDGE_RIGHT) -1f else 1f
                    if (!reduced) gesture.progress.snapTo(direction * event.progress)
                }
            } catch (cancelled: CancellationException) {
                scope.launch { gesture.progress.animateTo(0f, tween(BackMotion.cancelMillis)) }
                throw cancelled
            }
            gesture.release()
            navigation.back()
            gesture.progress.snapTo(0f)
        }
        val imageLoader = remember { { _: TimelineMedia -> picture } }
        val imageOrigin = remember { ImageMotionOrigin() }
        CompositionLocalProvider(LocalCachedTimelineImage provides imageLoader, LocalReducedMotion provides reduced,
            LocalImageMotionOrigin provides imageOrigin) {
            AndroidScreens(screen, dark, true, language = "ja", backGesture = gesture,
                backPreview = { navigation.previous?.path?.let(::page) }, historyEntryIds = navigation.entryIds,
                sidebar = if (reviewMotion) page("/") as AndroidScreen.Channels else null,
                dispatch = { action ->
                    when (action) {
                        is AndroidUiAction.Navigate -> navigation.navigate(when (action.page) {
                            TopPage.Home -> "/home"
                            TopPage.Channels -> "/"
                            TopPage.Search -> "/search"
                            TopPage.Notifications -> "/notifications"
                            TopPage.Bubble -> "/bubble"
                            TopPage.Settings -> "/settings"
                        })
                        is AndroidUiAction.OpenPost, is AndroidUiAction.OpenNotification -> navigation.navigate("/post")
                        is AndroidUiAction.OpenChannel, is AndroidUiAction.OpenSearchResult -> navigation.navigate("/conversation")
                        is AndroidUiAction.OpenSetting -> navigation.navigate("/settings-${action.id}")
                        is AndroidUiAction.OpenThread -> navigation.navigate("/thread")
                        AndroidUiAction.ComposePost -> navigation.navigate("/compose")
                        AndroidUiAction.Back -> navigation.back()
                        is AndroidUiAction.TextChanged -> draft = action.text
                        is AndroidUiAction.ActOnEntry -> if (action.operation == EntryOperation.Media) {
                            selection = selectMediaPreview(action.item.media, action.value)
                        }
                        is AndroidUiAction.UseInputTool -> if (action.tool == InputTool.Emoji) emoji = true
                        else -> Unit
                    }
                }) { _, _ -> }
            selection?.let {
                val origin = remember(it) { imageOrigin.take(it.selected) }
                TimelineImageViewer(it, { selection = null }, {}, origin) { _, _ -> }
            }
            if (emoji) EmojiPicker("絵文字", AndroidColors(dark),
                unicode = listOf(EmojiChoice("🌸", "🌸", "さくら"), EmojiChoice("😀", "😀", "笑顔")),
                custom = emptyList(), loadKitchen = { null }, loadImage = { null }, dismiss = { emoji = false }) { choice ->
                draft += choice.value
                emoji = false
            }
        }
    }
}
