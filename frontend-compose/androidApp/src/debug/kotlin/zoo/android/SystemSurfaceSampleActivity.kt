package zoo.android

import android.app.*
import androidx.activity.ComponentActivity
import androidx.lifecycle.lifecycleScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.SystemBarStyle
import zoo.android.ui.*
import android.content.*
import android.os.Bundle
import android.view.MotionEvent
import android.os.Build
import android.graphics.Bitmap
import androidx.core.graphics.drawable.toBitmap
import androidx.core.content.FileProvider
import kotlinx.serialization.json.JsonArray
import java.io.File
import zoo.obj

/** Debug-only fixture for capturing Android-owned surfaces with non-personal sample data. */
class SystemSurfaceSampleActivity : ComponentActivity() {
    override fun dispatchTouchEvent(event: MotionEvent): Boolean {
        if (intent.action == "zoo.sample.CHANNEL_PERFORMANCE" && event.actionMasked == MotionEvent.ACTION_UP) {
            markChannelSample("touch")
        }
        return super.dispatchTouchEvent(event)
    }

    override fun onCreate(state: Bundle?) {
        super.onCreate(state)
        if (intent.action == "zoo.sample.CHANNEL_PERFORMANCE") {
            showChannelPerformanceSample(
                seed = intent.getBooleanExtra("seed", false),
                rich = intent.getBooleanExtra("rich", false),
                delayMillis = intent.getIntExtra("delayMs", 0).coerceIn(0, 3_000).toLong(),
                prepared = intent.getBooleanExtra("prepared", false),
                connected = intent.getBooleanExtra("connected", false),
                homePosts = intent.getIntExtra("homePosts", 80).coerceIn(0, 200),
            )
            return
        }
        if (intent.action == "zoo.sample.SHADE") {
            lifecycleScope.launch {
                captureShade(intent.getStringExtra("state") ?: "overview")
                finish()
            }
            return
        }
        if (intent.action == "zoo.sample.CONVERSATION") {
            val entries = listOf(TimelineItem("1", "はる", "明日の展示は10時からです。", "10:00"))
            setContent {
                AndroidScreens(AndroidScreen.Conversation("dev", "開発", "", entries, InputState()),
                    false, true, dispatch = { if (it == AndroidUiAction.Back) finish() }, language = "ja") { _, _ -> }
            }
            return
        }
        if (intent.action == "zoo.sample.BUBBLE" && android.os.Build.VERSION.SDK_INT >= 30) {
            val manager = getSystemService(NotificationManager::class.java)
            manager.createNotificationChannel(NotificationChannel("sample", "画面検証", NotificationManager.IMPORTANCE_HIGH))
            val row = obj("actor_id" to "haru", "notification_type" to "channel_message",
                "display_data" to obj("actor" to obj("display_name" to "はる"), "channel" to obj("channel_name" to "開発")))
            val launch = Intent(this, SystemSurfaceSampleActivity::class.java).setAction("zoo.sample.CONVERSATION")
            val body = "明日の展示は10時からです。"
            manager.notify(7106, messageNotification(this, "sample", row)
                .setContentIntent(PendingIntent.getActivity(this, 0, launch, PendingIntent.FLAG_IMMUTABLE))
                .setStyle(notificationStyle(row, body, "自分", null))
                .attachConversation(this, ConversationTarget("sample", "dev"), launch, row,
                    ConversationKind.Channel, null, false).build())
            finish()
            return
        }
        if (intent.action == "zoo.sample.ZAP") {
            showZapSample(intent.getBooleanExtra("dark", false))
            return
        }
        if (intent.action == "zoo.sample.SEARCH") {
            showSearchSample(intent.getBooleanExtra("dark", false), intent.getStringExtra("state") ?: "results")
            return
        }
        if (intent.action == "zoo.sample.MFM") {
            val dark = intent.getBooleanExtra("dark", false)
            val body = """
                # MFM と数式
                本文の途中に \(E = mc^2\) を入れられます。

                > **引用**には *斜体* や ~~取り消し線~~ も使えます。

                \[
                \int_{-\infty}^{\infty} e^{-x^2}\,dx = \sqrt{\pi}
                \]

                <center>行列の例</center>
                \[A = \begin{pmatrix} 1 & 2 \\ 3 & 4 \end{pmatrix}\]

                ```kotlin
                val energy = mass * c * c
                ```
            """.trimIndent()
            val post = TimelineItem("mfm-sample", "はる", body, "10:00",
                canReact = true, canRepost = true,
                postHeader = PostHeaderData("@haru", "11/28 10:00", PostAudience.Public, null, "zli.chat"))
            setContent {
                AndroidScreens(AndroidScreen.Home(listOf(post), timeline = "home"),
                    dark, true, dispatch = {}, language = "ja") { _, _ -> }
            }
            return
        }
        if (intent.action == "zoo.sample.STATUS_BAR") {
            val dark = intent.getBooleanExtra("dark", false)
            val clear = android.graphics.Color.TRANSPARENT
            val style = if (dark) SystemBarStyle.dark(clear) else SystemBarStyle.light(clear, clear)
            enableEdgeToEdge(statusBarStyle = style, navigationBarStyle = style)
            val entries = (1..24).map { n ->
                TimelineItem("sample-$n", "はる", if (n == 1) "北口で受付を始めました。" else "展示の様子をお届けします。", "10:00",
                    canReact = true, canRepost = true, postHeader = PostHeaderData("@haru", "11/28 10:00", PostAudience.Public, null, "zli.chat"))
            }
            setContent {
                AndroidScreens(AndroidScreen.Home(entries, timeline = "home"), dark, true,
                    dispatch = {}, language = "ja") { _, _ -> }
            }
            return
        }
        if (intent.action == "zoo.sample.SHARE") {
            val file = File(cacheDir, "preview-files/展示メモ.txt")
            file.parentFile?.mkdirs()
            file.writeText("明日の展示は10時からです。")
            val uri = FileProvider.getUriForFile(this, "${packageName}.preview-files", file)
            startActivity(Intent.createChooser(fileShareIntent(contentResolver, uri, file.name, "text/plain"), file.name))
        } else {
            val manager = getSystemService(NotificationManager::class.java)
            manager.createNotificationChannel(NotificationChannel("sample", "画面検証", NotificationManager.IMPORTANCE_DEFAULT))
            listOf("mention", "reply", "reaction", "dm", "channel_message").forEachIndexed { index, kind ->
                val row = obj("created_at" to java.time.Instant.now().toString(), "actor_id" to "haru", "notification_type" to kind,
                    "display_data" to obj("actor" to obj("display_name" to "はる"), "channel" to obj("channel_name" to "開発"),
                        "message" to obj("content" to "明日の展示は10時からです。"),
                        "reactions" to JsonArray(listOf(obj("user_id" to "haru", "emoji" to "👏")))))
                val body = notificationBody(row) { _, actor -> "${actor}さんがリアクションしました" }
                manager.notify(7100 + index, messageNotification(this, "sample", row)
                    .setGroup("sample.$kind").setContentText(body).setStyle(notificationStyle(row, body, "自分", null))
                    .apply { if (kind == "reaction") reactionIcon(row, reactionKey(row), body) }.build())
            }
        }
        finish()
    }

    private suspend fun captureShade(mode: String) {
        val manager = getSystemService(NotificationManager::class.java)
        val channel = "sample.shade"
        manager.createNotificationChannel(NotificationChannel(channel, "通知の見本", NotificationManager.IMPORTANCE_DEFAULT)
            .apply { setSound(null, null) })
        for (id in 7200..7205) manager.cancel(id)
        if (mode == "clear") return
        val launch = Intent(this, SystemSurfaceSampleActivity::class.java).setAction("zoo.sample.CONVERSATION")
        val open = PendingIntent.getActivity(this, 0, launch, PendingIntent.FLAG_IMMUTABLE)
        val clear = PendingIntent.getActivity(this, 1, Intent(this, SystemSurfaceSampleActivity::class.java)
            .setAction("zoo.sample.SHADE").putExtra("state", "clear"), PendingIntent.FLAG_IMMUTABLE)
        val now = System.currentTimeMillis()
        val avatar = getDrawable(android.R.drawable.sym_def_app_icon)!!.toBitmap(96, 96)
        val second = getDrawable(android.R.drawable.ic_menu_gallery)!!.toBitmap(96, 96)
        fun notice(index: Int, kind: String, image: Bitmap?, previous: Notification? = null,
                   group: String? = null, shortcut: Boolean = false, room: String = "開発"): Notification {
            val author = if (index == 1) "あおい" else "はる"
            val body = when (index) {
                1 -> "参加者に地図を送りました。"
                3 -> "ありがとうございます。"
                4 -> "会場の準備ができました。"
                else -> "明日の展示は10時からです。"
            }
            val channelId = if (room == "開発") "sample-dev" else "sample-event"
            val row = obj("created_at" to java.time.Instant.ofEpochMilli(now + index).toString(),
                "actor_id" to author, "channel_id" to channelId, "notification_type" to kind,
                "display_data" to obj("actor" to obj("display_name" to author),
                    "channel" to obj("channel_name" to room)))
            val builder = messageNotification(this, channel, row).setContentIntent(open)
                .setContentText(body).setStyle(notificationStyle(row, body, "自分", image)).setGroup(group)
                .addAction(Notification.Action.Builder(null, "既読にする", clear).build())
            if (kind == "reaction") builder.reactionIcon(row, "👏", body) else builder.setLargeIcon(image)
            if (shortcut && Build.VERSION.SDK_INT >= 30) {
                builder.addExtras(Bundle().apply {
                    putString(CONVERSATION_NOTICE, "sample-$index")
                    putString(PUSH_KIND, kind)
                })
                builder.attachConversation(this, ConversationTarget("sample", channelId), launch, row,
                    ConversationKind.Channel, image, false)
            }
            return builder.build().withUnread(this, previous)
        }
        when (mode) {
            "conversation" -> {
                val earlier = notice(0, "mention", avatar, shortcut = true)
                manager.notify(7200, notice(1, "channel_message", second, earlier, shortcut = true))
            }
            "series" -> {
                val first = notice(0, "mention", avatar, shortcut = true)
                manager.notify(7200, first)
                delay(1800)
                val next = notice(1, "channel_message", second, first, shortcut = true)
                manager.notify(7200, next)
                delay(1600)
                manager.notify(7200, notice(3, "reply", avatar, next, shortcut = true))
                delay(1600)
                manager.notify(7204, notice(4, "mention", avatar, shortcut = true, room = "展示"))
                delay(1600)
                manager.notify(7205, notice(2, "reaction", null))
            }
            "group" -> {
                val group = "sample.mentions"
                manager.notify(7201, notice(0, "mention", avatar, group = group))
                manager.notify(7202, notice(1, "mention", second, group = group))
                manager.notify(7203, zooNotification(this, channel).conversationSummary(group, "#開発", 2,
                    listOf("はる: 明日の展示は10時からです。", "あおい: 参加者に地図を送りました。"), open).build())
            }
            "single" -> manager.notify(7200, notice(0, "mention", avatar))
            "reaction" -> manager.notify(7200, notice(0, "reaction", null))
            "read-error" -> manager.notify(7200, notice(0, "reaction", null)
                .withPushError(this, appText("notifications.readError")))
            else -> {
                manager.notify(7200, notice(0, "mention", avatar))
                manager.notify(7201, notice(1, "channel_message", second, shortcut = true))
                manager.notify(7202, notice(2, "reaction", null))
            }
        }
    }
}
