package zoo.android

import android.os.Bundle
import android.view.WindowManager
import androidx.activity.SystemBarStyle
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.text.TextRange
import kotlinx.coroutines.launch
import zoo.android.ui.*

/** 固定データでチャンネル一覧、会話と端末の入力・選択画面を撮る。送信や外部接続は行わない。 */
class ChannelDesignSampleActivity : ConversationHostActivity() {
    override fun onCreate(state: Bundle?) {
        super.onCreate(state)
        window.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE)
        val dark = intent.getBooleanExtra("dark", false)
        val clear = android.graphics.Color.TRANSPARENT
        val style = if (dark) SystemBarStyle.dark(clear) else SystemBarStyle.light(clear, clear)
        enableEdgeToEdge(statusBarStyle = style, navigationBarStyle = style)
        if (intent.action == "zoo.sample.MOTION") {
            showMotionSample(dark)
            return
        }
        if (intent.action == "zoo.sample.CHANNEL_FOLDERS") {
            showFolders(dark)
            return
        }
        val notes = listOf(
            "入口の案内を北側にも置きました。",
            "説明カードの見本を作りました。",
            "奥の棚に小さい作品も並べられそうです。",
            "午後の光だと右側の配置が見やすかったです。",
            "机を少し手前に出して、通路の幅を測り直しました。",
            "明日は照明の角度を試しましょう。",
        )
        val entries = (1..18).map { index ->
            val author = if (index % 2 == 0) "あおい" else "はる"
            TimelineItem("exhibit-$index", author, notes[(index - 1) % notes.size], "10:${10 + index}",
                authorId = author)
        }
        setContent {
            val scope = rememberCoroutineScope()
            var draft by rememberSaveable { mutableStateOf("") }
            var selection by remember { mutableStateOf<TextRange?>(null) }
            var emoji by remember { mutableStateOf(false) }
            var picking by remember { mutableStateOf(false) }
            var attachments by rememberSaveable { mutableIntStateOf(0) }
            val sent = remember { mutableStateListOf<TimelineItem>() }
            val files = List(attachments) { "sample-$it" to "展示資料${it + 1}.png" }
            val reply = intent.action == "zoo.sample.POST_REPLY"
            val input = InputState(text = draft, selection = selection, files = files,
                hasAttachments = files.isNotEmpty(), lastSend = sent.lastOrNull()?.id,
                postAttachmentsAvailable = reply && intent.getBooleanExtra("allowReplyPhotos", true))
            val screen = when (intent.action) {
                "zoo.sample.CHANNEL_THREAD" -> AndroidScreen.Thread("試作展示室", entries.first(), entries.drop(1) + sent, input)
                // 画像を選べる場合の返信の試作。選択した件数だけを反映し、送信はしない。
                "zoo.sample.POST_REPLY" -> AndroidScreen.Post(entries.first(), entries.drop(1).take(3) + sent, input)
                else -> AndroidScreen.Conversation("exhibit", "試作展示室", "", entries + sent, input,
                    canCall = true, channelDetails = ChannelHeaderDetails(visibility = UiIcon.ChannelHash,
                        visibilityLabel = "公開チャンネル", topic = "展示用の試作品と進捗", memberCount = "8 人",
                        canAddMember = true, notificationLevel = "メンション"))
            }
            fun pick(photos: Boolean) {
                if (picking) return
                picking = true
                scope.launch {
                    try {
                        // 撮影には件数だけを使い、実ファイルの名前や内容を表示・送信しない。
                        val selected = chooseFiles(photos = photos)
                        attachments = (attachments + selected.size).coerceAtMost(zoo.MAX_ATTACHMENTS)
                    } finally { picking = false }
                }
            }
            AndroidScreens(screen, dark, true, language = "ja", dispatch = { action ->
                when (action) {
                    AndroidUiAction.Back -> finish()
                    is AndroidUiAction.TextChanged -> draft = action.text
                    is AndroidUiAction.SelectInput -> selection = action.range
                    is AndroidUiAction.RemoveFile -> attachments = (attachments - 1).coerceAtLeast(0)
                    AndroidUiAction.SystemPhotos -> pick(photos = true)
                    is AndroidUiAction.UseInputTool -> when (action.tool) {
                        InputTool.Emoji -> emoji = true
                        // 撮影用の一覧だけを更新し、外部には送らない。
                        InputTool.Send -> if (draft.isNotBlank() || attachments > 0) {
                            sent += TimelineItem("sample-send-${sent.size}", "自分", draft.ifBlank { "添付資料" },
                                "10:29", authorId = "me")
                            draft = ""
                            selection = null
                            attachments = 0
                        }
                        InputTool.Attach, InputTool.Photos -> pick(photos = reply || action.tool == InputTool.Photos)
                        else -> Unit
                    }
                    else -> Unit
                }
            }) { _, _ -> }
            if (emoji) EmojiPicker(
                title = "絵文字", colors = AndroidColors(dark),
                unicode = listOf(EmojiChoice("🌸", "🌸", "さくら"), EmojiChoice("😀", "😀", "笑顔")),
                custom = emptyList(), loadKitchen = { null }, loadImage = { null }, dismiss = { emoji = false },
            ) { choice ->
                val range = selection ?: TextRange(draft.length)
                draft = draft.replaceRange(range.min, range.max, choice.value)
                selection = TextRange(range.min + choice.value.length)
                emoji = false
            }
        }
    }

    private fun showFolders(dark: Boolean) {
        val topics = listOf("展示", "受付", "記録", "会場", "資料", "案内")
        val channels = listOf(
            "展示-準備", "受付-当日", "記録-日誌", "会場-入口", "受付-連絡", "展示-作品",
            "展示-相談", "会場-設営", "資料-印刷", "案内-地図", "資料-原稿", "案内-掲示",
        ).mapIndexed { index, name -> ChannelItem("c$index", name, unread = index in setOf(4, 5, 7, 9)) }
        val screen = AndroidScreen.Channels(
            sections = listOf(
                ChannelSection("参加中", channels),
                ChannelSection("ダイレクトメッセージ", listOf(ChannelItem("dm", "はる", direct = true)),
                    ChannelSectionKind.DirectMessages),
            ),
            themeTopics = topics.map { ThemeTopic("$it-", it) },
            selected = "c5",
        )
        setContent {
            AndroidScreens(screen, dark, true, language = "ja", dispatch = {}) { _, _ -> }
        }
    }
}
