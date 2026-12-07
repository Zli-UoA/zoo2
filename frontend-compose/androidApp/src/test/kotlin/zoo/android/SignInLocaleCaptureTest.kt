package zoo.android

import android.app.Activity
import android.graphics.Bitmap
import android.graphics.Canvas
import android.os.Looper
import android.view.View
import android.view.ViewGroup
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.platform.ViewRootForTest
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getAllSemanticsNodes
import androidx.compose.ui.semantics.getOrNull
import java.io.File
import kotlin.test.*
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import zoo.android.phone.phoneDictionaryLocale
import zoo.android.ui.InputState
import zoo.android.ui.LocalAndroidTranslation
import zoo.android.ui.TopPage

/**
 * アプリの言語を選んでいない新規インストールでは、端末の言語でログイン前の画面を表示する（`docs/android-design.md` の
 * 「フォントと言語」）。キャプチャを `build/reports/ui` に残す（PR の確認用。画像の差分判定はしない）。
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "en-rUS-w411dp-h891dp-xxhdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class SignInLocaleCaptureTest {
    @Test fun signInUsesTheDeviceLanguageWhenNoAppLanguageIsSaved() {
        val controller = Robolectric.buildActivity(ComponentActivity::class.java)
        controller.get().setTheme(android.R.style.Theme_Material_Light_NoActionBar)
        val activity = controller.setup().get()
        val prefs = activity.getSharedPreferences("preferences", Activity.MODE_PRIVATE)
        prefs.edit().remove("locale").commit()

        val language = androidLanguage(prefs, deviceLanguageTags(activity))
        assertEquals("en", language)
        assertEquals("en", AppTranslator(activity).locale)
        assertEquals("en", phoneDictionaryLocale(activity))
        assertEquals("Log in", activity.appText("auth.login"))

        val translator = AppTranslator(activity)
        activity.setContent {
            CompositionLocalProvider(LocalAndroidTranslation provides { key, args -> translator.t(key, *args) }) {
                SignInRoute(
                    dark = false, language = language, restoring = false, savedHomeDisplay = null,
                    selectedPage = TopPage.Home, selectPage = {}, channelId = null, dispatch = {},
                    draft = InputState(), startupSends = emptyList(), searchText = "",
                    searchType = zoo.GlobalSearchType.entries.first(), cachedLinkPreviews = emptyMap(), restoreLinkPreview = {},
                    error = "", homeScroll = HomeScrollState(), startupAccount = null, restoredImages = null,
                    retry = null, restoreDiagnostics = "", connect = { _, _ -> },
                )
            }
        }
        shadowOf(Looper.getMainLooper()).idle()
        val root = activity.window.decorView
        val width = activity.resources.displayMetrics.widthPixels
        val height = activity.resources.displayMetrics.heightPixels
        root.measure(View.MeasureSpec.makeMeasureSpec(width, View.MeasureSpec.EXACTLY), View.MeasureSpec.makeMeasureSpec(height, View.MeasureSpec.EXACTLY))
        root.layout(0, 0, width, height)
        shadowOf(Looper.getMainLooper()).idle()
        val bitmap = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
        root.draw(Canvas(bitmap))
        val directory = File(System.getProperty("zoo.uiScreenshotDir") ?: "build/reports/ui").apply { mkdirs() }
        val file = File(directory, "sign-in-device-english-light.png")
        file.outputStream().use { bitmap.compress(Bitmap.CompressFormat.PNG, 100, it) }
        assertTrue(file.length() > 0)

        fun find(view: View): ViewRootForTest? = view as? ViewRootForTest
            ?: (view as? ViewGroup)?.let { group -> (0 until group.childCount).firstNotNullOfOrNull { find(group.getChildAt(it)) } }
        val texts = checkNotNull(find(root)).semanticsOwner.getAllSemanticsNodes(mergingEnabled = true)
            .flatMap { node -> node.config.getOrNull(SemanticsProperties.Text).orEmpty().map { it.text } }
        val japanese = Regex("[\\u3040-\\u30ff]")
        assertTrue(texts.none { japanese.containsMatchIn(it) }, texts.toString())
        assertTrue(texts.isNotEmpty())
    }
}
