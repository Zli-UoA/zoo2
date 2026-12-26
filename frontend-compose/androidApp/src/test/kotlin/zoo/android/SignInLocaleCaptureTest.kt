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
        val activity = englishActivity()
        assertEquals("Log in", activity.appText("auth.login"))
        val texts = capture(activity, "", "sign-in-device-english-light.png")
        val japanese = Regex("[\\u3040-\\u30ff]")
        assertTrue(texts.none { japanese.containsMatchIn(it) }, texts.toString())
        assertTrue(texts.isNotEmpty())
    }

    /**
     * ID トークンの検証の失敗（aud・iss・exp・nonce の不一致など）は、ログイン画面の表示言語で出す（Web と同じ
     * `auth.oidcErrors.*`）。共通コードの日本語の文言をそのまま出さない。
     */
    @Test fun idTokenValidationErrorsUseTheDisplayLanguage() {
        val activity = englishActivity()
        val text = activity.loginText()
        fun shown(problem: zoo.crypto.ReauthException.IdTokenProblem) = loginErrorText(
            zoo.crypto.ReauthException(zoo.crypto.ReauthException.Reason.INVALID_ID_TOKEN, "日本語の診断文", problem), text)
        assertEquals("The ID token audience does not match", shown(zoo.crypto.ReauthException.IdTokenProblem.AUDIENCE_MISMATCH))
        assertEquals("The ID token issuer does not match", shown(zoo.crypto.ReauthException.IdTokenProblem.ISSUER_MISMATCH))
        assertEquals("The ID token has expired", shown(zoo.crypto.ReauthException.IdTokenProblem.EXPIRED))
        assertEquals("The ID token nonce does not match", shown(zoo.crypto.ReauthException.IdTokenProblem.NONCE_MISMATCH))
        assertEquals("The ID token is missing or cannot be decoded", shown(zoo.crypto.ReauthException.IdTokenProblem.MALFORMED))
        // 検証の関数が投げる失敗にも、理由が付いている。
        val failure = assertFailsWith<zoo.crypto.ReauthException> {
            zoo.crypto.validateIdToken("x.${java.util.Base64.getUrlEncoder().withoutPadding().encodeToString(
                """{"iss":"https://auth.test","aud":"other","exp":9999999999,"nonce":"n"}""".toByteArray())}.y",
                "https://auth.test", "client", "n", 0)
        }
        assertEquals("The ID token audience does not match", loginErrorText(failure, text))

        val error = checkNotNull(loginErrorText(failure, text))
        val texts = capture(activity, error, "sign-in-id-token-error-english-light.png")
        assertTrue(texts.any { error in it }, texts.toString())
        val japanese = Regex("[\\u3040-\\u30ff]")
        assertTrue(texts.none { japanese.containsMatchIn(it) }, texts.toString())
    }

    private fun englishActivity(): ComponentActivity {
        val controller = Robolectric.buildActivity(ComponentActivity::class.java)
        controller.get().setTheme(android.R.style.Theme_Material_Light_NoActionBar)
        val activity = controller.setup().get()
        val prefs = activity.getSharedPreferences("preferences", Activity.MODE_PRIVATE)
        prefs.edit().remove("locale").commit()
        assertEquals("en", androidLanguage(prefs, deviceLanguageTags(activity)))
        assertEquals("en", AppTranslator(activity).locale)
        assertEquals("en", phoneDictionaryLocale(activity))
        return activity
    }

    /** ログイン画面を描いて `build/reports/ui` に残し、画面の文言を返す。 */
    private fun capture(activity: ComponentActivity, error: String, name: String): List<String> {
        val translator = AppTranslator(activity)
        activity.setContent {
            CompositionLocalProvider(LocalAndroidTranslation provides { key, args -> translator.t(key, *args) }) {
                SignInRoute(
                    dark = false, language = "en", restoring = false, savedHomeDisplay = null,
                    selectedPage = TopPage.Home, selectPage = {}, channelId = null, dispatch = {},
                    draft = InputState(), startupSends = emptyList(), searchText = "",
                    searchType = zoo.GlobalSearchType.entries.first(), cachedLinkPreviews = emptyMap(), restoreLinkPreview = {},
                    error = error, homeScroll = HomeScrollState(), startupChannels = null, restoredImages = null,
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
        val file = File(directory, name)
        file.outputStream().use { bitmap.compress(Bitmap.CompressFormat.PNG, 100, it) }
        assertTrue(file.length() > 0)

        fun find(view: View): ViewRootForTest? = view as? ViewRootForTest
            ?: (view as? ViewGroup)?.let { group -> (0 until group.childCount).firstNotNullOfOrNull { find(group.getChildAt(it)) } }
        return checkNotNull(find(root)).semanticsOwner.getAllSemanticsNodes(mergingEnabled = true)
            .flatMap { node -> node.config.getOrNull(SemanticsProperties.Text).orEmpty().map { it.text } }
    }
}
