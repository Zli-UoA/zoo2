package zoo.android

import android.app.*
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.SystemBarStyle
import zoo.android.ui.*
import android.content.*
import android.os.Bundle
import android.view.MotionEvent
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
                    .apply { if (kind == "reaction") reactionIcon(row, reactionKey(row)) }
                    .setGroup("sample.$kind").setContentText(body).setStyle(notificationStyle(row, body, "自分", null)).build())
            }
        }
        finish()
    }
}
