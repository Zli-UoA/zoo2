package zoo.android

import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import io.ktor.client.HttpClient
import io.ktor.client.engine.okhttp.OkHttp
import java.util.UUID
import zoo.Config
import zoo.Platform
import zoo.ZooApi
import zoo.android.ui.AndroidScreen
import zoo.android.ui.AndroidScreens
import zoo.android.ui.TimelineItem

/** ADB-only verification against the loopback development backend through adb reverse. */
internal fun ComponentActivity.showLimeSample(dark: Boolean) {
    val user = "00000000-0000-4000-8000-000000000077"
    enableEdgeToEdge()
    setContent {
        val http = remember { HttpClient(OkHttp) { followRedirects = false } }
        DisposableEffect(http) { onDispose { http.close() } }
        val api = remember(http) {
            ZooApi(Config("http://localhost:8000", "/api/shapes", user, false), object : Platform {
                override suspend fun headers() = mapOf("X-Dev-User" to user)
                override suspend fun readCache(key: String): String? = null
                override suspend fun writeCache(key: String, value: String) = Unit
                override fun uuid() = UUID.randomUUID().toString()
                override fun now() = java.time.Instant.now().toString()
                override fun navigate(path: String) = Unit
                override fun translate(key: String, args: Map<String, String>) = key
                override fun action(name: String) = Unit
                override fun time(timestamp: String) = ""
                override fun day(timestamp: String) = ""
            }, http)
        }
        var open by remember { mutableStateOf(false) }
        val item = TimelineItem("lime-sample", "Zoo", "ホームから LIME を開く", "10:00")
        AndroidScreens(
            AndroidScreen.Home(listOf(item), openLime = { open = true }),
            dark, true, dispatch = {}, language = "ja",
        ) { _, _ -> }
        if (open) LimeDialog(api, dark, "ja") { open = false }
    }
}
