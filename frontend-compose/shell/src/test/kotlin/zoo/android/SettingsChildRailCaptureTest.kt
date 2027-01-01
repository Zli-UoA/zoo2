package zoo.android

import android.app.Activity
import android.graphics.Bitmap
import android.graphics.Canvas
import android.os.Looper
import android.view.View
import android.view.ViewGroup
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.platform.ViewRootForTest
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsNode
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getAllSemanticsNodes
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.unit.Density
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.*
import io.ktor.http.*
import java.io.File
import kotlin.test.*
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import zoo.*
import zoo.android.phone.AndroidPhoneHost
import zoo.android.ui.TopPage

/**
 * 幅の広い画面で、設定から開く子画面（SIP・アプリの更新）にもナビゲーションレールを出し、「設定」を選択中にする
 * （`docs/android.md` の「画面と操作」）。キャプチャを `build/reports/ui` に残す（PR の確認用。画像の差分判定はしない）。
 * 「暗号化」の画面も同じ指定だが、E2EE の初期化が要るのでここでは描かない。
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "ja-rJP-w840dp-h900dp-xhdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class SettingsChildRailCaptureTest {
    private fun render(name: String, content: @Composable () -> Unit): List<SemanticsNode> {
        val controller = Robolectric.buildActivity(ComponentActivity::class.java)
        controller.get().setTheme(android.R.style.Theme_Material_Light_NoActionBar)
        val activity = controller.setup().get()
        activity.setContent { content() }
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
        val file = File(directory, "$name.png")
        file.outputStream().use { bitmap.compress(Bitmap.CompressFormat.PNG, 100, it) }
        assertTrue(file.length() > 0)
        fun find(view: View): ViewRootForTest? = view as? ViewRootForTest
            ?: (view as? ViewGroup)?.let { group -> (0 until group.childCount).firstNotNullOfOrNull { find(group.getChildAt(it)) } }
        return checkNotNull(find(root)).semanticsOwner.getAllSemanticsNodes(mergingEnabled = true)
    }

    private fun railItem(nodes: List<SemanticsNode>, label: String): SemanticsNode? = nodes.firstOrNull { node ->
        node.config.getOrNull(SemanticsProperties.Text)?.any { it.text == label } == true &&
            generateSequence(node.parent) { it.parent }.any { it.config.getOrNull(SemanticsProperties.TestTag) == "navigation-rail" }
    }

    private fun assertSettingsSelected(nodes: List<SemanticsNode>, navigated: List<TopPage>) {
        assertEquals(true, railItem(nodes, "設定")?.config?.getOrNull(SemanticsProperties.Selected))
        assertEquals(false, railItem(nodes, "ホーム")?.config?.getOrNull(SemanticsProperties.Selected))
        // レールのタブから、ほかのトップへ移れる。
        railItem(nodes, "ホーム")!!.config[SemanticsActions.OnClick].action!!.invoke()
        assertEquals(listOf(TopPage.Home), navigated)
    }

    @Test fun sipKeepsTheRailWithSettingsSelected() {
        val http = HttpClient(MockEngine { respond("[]", headers = headersOf(HttpHeaders.ContentType, "application/json")) })
        val scope = CoroutineScope(SupervisorJob())
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        val config = zoo.Config("https://zoo.test", "/api/shapes", "me", false)
        val platform = testAndroidPlatform(activity, http, config)
        platform.online(false)
        val transport = object : Platform by platform {
            override suspend fun headers() = emptyMap<String, String>()
        }
        val session = Session(Repository(config, transport, http, scope, synchronize = false), scope, platform.env)
        val phone = AndroidPhoneHost(activity, session, http) {}
        try {
            val navigated = mutableListOf<TopPage>()
            val nodes = render("settings-sip-tablet-rail-light") {
                SipRoute(session, phone.controller, null, {}) { navigated += it }
            }
            assertSettingsSelected(nodes, navigated)
        } finally {
            phone.close()
            scope.cancel()
            http.close()
        }
    }

    /** 英語の表示でも、レールのタブ名を表示言語にする（会話などを包む翻訳の外で描く子画面にも渡す）。 */
    @Test
    @Config(qualifiers = "en-w840dp-h900dp-xhdpi")
    fun settingsChildPagesTranslateTheRailLabels() {
        val http = HttpClient(MockEngine { respond("[]", headers = headersOf(HttpHeaders.ContentType, "application/json")) })
        val scope = CoroutineScope(SupervisorJob())
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        activity.getSharedPreferences("preferences", Activity.MODE_PRIVATE).edit().putString("locale", "en").commit()
        val config = zoo.Config("https://zoo.test", "/api/shapes", "me", false)
        val platform = testAndroidPlatform(activity, http, config)
        platform.online(false)
        assertEquals("en", platform.env.locale)
        val transport = object : Platform by platform {
            override suspend fun headers() = emptyMap<String, String>()
        }
        val session = Session(Repository(config, transport, http, scope, synchronize = false), scope, platform.env)
        val phone = AndroidPhoneHost(activity, session, http) {}
        try {
            fun assertEnglishRail(nodes: List<SemanticsNode>) {
                assertEquals(true, railItem(nodes, "Settings")?.config?.getOrNull(SemanticsProperties.Selected))
                assertNotNull(railItem(nodes, "Home"))
                assertNull(railItem(nodes, "ホーム"))
                assertNull(railItem(nodes, "設定"))
            }
            assertEnglishRail(render("settings-sip-tablet-rail-en-light") {
                SessionTranslation(session) { SipRoute(session, phone.controller, null, {}) {} }
            })
            // 旧版が文のまま（日本語で）保存した更新結果は、「翻訳できない」と添えて元の文を出す。
            zoo.android.update.UpdatePreferences(activity).values.edit().clear().putString("status", "最新です (1.0.0)").commit()
            val update = render("settings-app-update-tablet-rail-en-light") {
                SessionTranslation(session) {
                    zoo.android.update.UpdateSettings(androidx.compose.ui.platform.LocalContext.current, false, "en", {}) {}
                }
            }
            assertEnglishRail(update)
            val texts = update.flatMap { it.config.getOrNull(SemanticsProperties.Text).orEmpty().map { text -> text.text } }
            assertTrue("The previous check result can't be translated: 最新です (1.0.0)" in texts, texts.toString())
        } finally {
            phone.close()
            scope.cancel()
            http.close()
        }
    }

    /** 英語の表示で、設定のプロフィールの見出しと項目と、公開プロフィールの編集の保存ボタンを英語にする。 */
    @Test
    @Config(qualifiers = "en-w840dp-h900dp-xhdpi")
    fun profileRowsAndSaveAreEnglish() {
        val http = HttpClient(MockEngine { respond("[]", headers = headersOf(HttpHeaders.ContentType, "application/json")) })
        val scope = CoroutineScope(SupervisorJob())
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        activity.getSharedPreferences("preferences", Activity.MODE_PRIVATE).edit().putString("locale", "en").commit()
        val config = zoo.Config("https://zoo.test", "/api/shapes", "me", false)
        val platform = testAndroidPlatform(activity, http, config)
        platform.online(false)
        platform.issuer = "https://account.zoo.test/api/auth"
        val transport = object : Platform by platform {
            override suspend fun headers() = emptyMap<String, String>()
        }
        val session = Session(Repository(config, transport, http, scope, synchronize = false), scope, platform.env)
        val phone = AndroidPhoneHost(activity, session, http) {}
        val state = ConnectedScreenState(session, platform, phone.controller)
        try {
            val groups = state.category("account", platform.env, null)!!.groups
            val profile = groups.first().entries.map { it.title }
            assertEquals("Account", groups.first().title)
            // 本人の設定を読めるまで（オフライン）は、通知を「確認中…」として示し、在席の切り替えは出さない。
            assertEquals(listOf("Update your status", "Notifications", "Edit name and icon", "Edit profile", "View public page"), profile)
            val nodes = render("settings-profile-rows-en-light") {
                SessionTranslation(session) {
                    zoo.android.ui.AndroidScreens(zoo.android.ui.AndroidScreen.Settings(groups), false, true,
                        dispatch = {}, language = "en") { _, _ -> }
                }
            }
            assertTrue(nodes.none { node -> node.config.getOrNull(SemanticsProperties.Text)?.any {
                it.text == "名前・アイコンを編集" || it.text == "公開ページを見る" || it.text == "プロフィール" } == true })
            // グループの見出しも表示言語にする。
            assertTrue(nodes.any { node -> node.config.getOrNull(SemanticsProperties.Text)?.any { it.text == "Account" } == true })
            val editor = render("public-profile-edit-en-light") {
                SessionTranslation(session) {
                    zoo.android.ui.AndroidScreens(zoo.android.ui.AndroidScreen.EditChannel(session.t("activitypubSettings.editProfile"),
                        "Haru", "Building Zoo.", session.t("common.save"), true, parent = TopPage.Settings,
                        nameLabel = session.t("activitypubSettings.displayName"),
                        descriptionLabel = session.t("activitypubSettings.bio")), false, true,
                        dispatch = {}, language = "en") { _, _ -> }
                }
            }
            assertTrue(editor.any { node -> node.config.getOrNull(SemanticsProperties.Text)?.any { it.text == "Save" } == true })
            assertTrue(editor.none { node -> node.config.getOrNull(SemanticsProperties.Text)?.any { it.text == "保存" } == true })
        } finally {
            state.close()
            phone.close()
            scope.cancel()
            http.close()
        }
    }

    /**
     * 言語の一覧の先頭に「端末の言語に従う」を置き、言語を選んでいないときはそれを選択中にする（端末の言語から決めた
     * 言語を添える）。言語を選ぶとその言語だけを選択中にし、「端末の言語に従う」に戻すと保存した言語を消して
     * 端末の言語から決め直す。
     */
    private fun assertLanguageList(device: String, deviceName: String, chosen: String, capture: String) {
        val http = HttpClient(MockEngine { respond("[]", headers = headersOf(HttpHeaders.ContentType, "application/json")) })
        val scope = CoroutineScope(SupervisorJob())
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        val prefs = activity.getSharedPreferences("preferences", Activity.MODE_PRIVATE)
        prefs.edit().remove("locale").commit()
        val config = zoo.Config("https://zoo.test", "/api/shapes", "me", false)
        val platform = testAndroidPlatform(activity, http, config)
        platform.online(false)
        val transport = object : Platform by platform {
            override suspend fun headers() = emptyMap<String, String>()
        }
        val session = Session(Repository(config, transport, http, scope, synchronize = false), scope, platform.env)
        val phone = AndroidPhoneHost(activity, session, http) {}
        val state = ConnectedScreenState(session, platform, phone.controller)
        fun choices() = (state.settingsDetail(platform.env, emptyList()) as zoo.android.ui.AndroidScreen.SettingsDetail)
            .groups.single().entries.map { it as zoo.android.ui.SettingsEntry.Choice }
        fun selected() = choices().filter { it.selected }.map { it.id }
        try {
            assertNull(platform.savedLocale)
            assertEquals(device, platform.env.locale)
            state.overlay = "language"
            val system = choices().first()
            assertEquals("locale:system", system.id)
            assertEquals(session.t("language.system"), system.title)
            assertEquals(deviceName, system.description)
            assertEquals(listOf("locale:system"), selected())
            assertEquals(session.t("language.system"), state.category("display", platform.env, null)!!.groups
                .flatMap { it.entries }.filterIsInstance<zoo.android.ui.SettingsEntry.Destination>().single { it.id == "language" }.value)
            val nodes = render(capture) {
                SessionTranslation(session) {
                    zoo.android.ui.AndroidScreens(state.settingsDetail(platform.env, emptyList()), false, true,
                        dispatch = {}, language = platform.env.locale) { _, _ -> }
                }
            }
            val row = nodes.single { node -> node.config.getOrNull(SemanticsProperties.Text)?.any { it.text == session.t("language.system") } == true }
            assertEquals(true, row.config.getOrNull(SemanticsProperties.Selected))

            // 言語を選ぶと、その言語だけを選択中にして保存する。
            platform.action("locale:$chosen")
            assertEquals(chosen, prefs.getString("locale", null))
            assertEquals(chosen, platform.savedLocale)
            assertEquals(chosen, platform.env.locale)
            assertEquals(listOf("locale:$chosen"), selected())

            // 「端末の言語に従う」に戻すと、保存した言語を消して端末の言語に戻す。
            platform.action("locale:system")
            assertFalse(prefs.contains("locale"))
            assertNull(platform.savedLocale)
            assertEquals(device, platform.env.locale)
            assertEquals(device, appLocale(activity))
            assertEquals(listOf("locale:system"), selected())
        } finally {
            state.close()
            phone.close()
            scope.cancel()
            http.close()
        }
    }

    @Test
    @Config(qualifiers = "ja-rJP-w360dp-h760dp-xhdpi")
    fun languageListFollowsTheDeviceLanguageInJapanese() =
        assertLanguageList("ja", "日本語", "en", "settings-language-system-ja-light")

    @Test
    @Config(qualifiers = "en-rUS-w360dp-h760dp-xhdpi")
    fun languageListFollowsTheDeviceLanguageInEnglish() =
        assertLanguageList("en", "English", "ko-KR", "settings-language-system-en-light")

    /** 設定トップのテーマ欄は、内部の値（system・dark）ではなく、テーマの選択画面と同じ表示名を出す。 */
    private fun assertThemeLabels(locale: String, capture: String) {
        val http = HttpClient(MockEngine { respond("[]", headers = headersOf(HttpHeaders.ContentType, "application/json")) })
        val scope = CoroutineScope(SupervisorJob())
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        activity.getSharedPreferences("preferences", Activity.MODE_PRIVATE).edit().putString("locale", locale).remove("theme").commit()
        val config = zoo.Config("https://zoo.test", "/api/shapes", "me", false)
        val platform = testAndroidPlatform(activity, http, config)
        platform.online(false)
        val transport = object : Platform by platform {
            override suspend fun headers() = emptyMap<String, String>()
        }
        val session = Session(Repository(config, transport, http, scope, synchronize = false), scope, platform.env)
        val phone = AndroidPhoneHost(activity, session, http) {}
        val state = ConnectedScreenState(session, platform, phone.controller)
        fun themeValue() = state.category("display", platform.env, null)!!.groups.flatMap { it.entries }
            .filterIsInstance<zoo.android.ui.SettingsEntry.Destination>().single { it.id == "theme" }.value
        fun pickerTitle(theme: String): String {
            state.overlay = "theme"
            return (state.settingsDetail(platform.env, emptyList()) as zoo.android.ui.AndroidScreen.SettingsDetail)
                .groups.single().entries.single { it.id == "theme:$theme" }.title
        }
        try {
            assertEquals(locale, platform.env.locale)
            assertEquals("system", platform.env.theme)
            assertEquals(session.t("android.settings.themeSystem"), themeValue())
            assertEquals(pickerTitle("system"), themeValue())
            platform.action("theme:light")
            assertEquals(session.t("theme.light"), themeValue())
            assertEquals(pickerTitle("light"), themeValue())
            platform.action("theme:dark")
            assertEquals("dark", platform.env.theme)
            assertEquals(session.t("theme.dark"), themeValue())
            assertEquals(pickerTitle("dark"), themeValue())
            state.overlay = null
            val nodes = render(capture) {
                SessionTranslation(session) {
                    CompositionLocalProvider(LocalDensity provides Density(LocalDensity.current.density, 1.8f)) {
                        zoo.android.ui.AndroidScreens(checkNotNull(state.category("display", platform.env, null)), true, true,
                            dispatch = {}, language = locale) { _, _ -> }
                    }
                }
            }
            val texts = nodes.flatMap { it.config.getOrNull(SemanticsProperties.Text).orEmpty().map { text -> text.text } }
            assertTrue(texts.any { session.t("theme.dark") in it }, texts.toString())
            assertTrue(texts.none { it == "dark" || it == "system" }, texts.toString())
            assertEquals(1, texts.count { session.t("settings.scopeDevice") in it })
            assertEquals(1, texts.count { it == session.t("settings.scopeAccount") })
            platform.systemDark(false)
            assertTrue(platform.env.dark)
            platform.action("theme:system")
            assertEquals("system", platform.env.theme)
            assertFalse(platform.env.dark)
            state.overlay = "theme"
            val themeScreen = state.settingsDetail(platform.env, emptyList())
            for ((night, label) in listOf(false to "light", true to "dark")) {
                platform.systemDark(night)
                assertEquals(night, platform.env.dark)
                val themeNodes = render("settings-theme-system-$locale-$label") {
                    SessionTranslation(session) {
                        CompositionLocalProvider(LocalDensity provides Density(LocalDensity.current.density, if (night) 1.8f else 1f)) {
                            zoo.android.ui.AndroidScreens(themeScreen, platform.env.dark, true, dispatch = {}, language = locale) { _, _ -> }
                        }
                    }
                }
                val scope = session.t("settings.scopeDevice")
                assertEquals(1, themeNodes.count { node ->
                    node.config.getOrNull(SemanticsProperties.Text)?.any { it.text == scope } == true
                })
                val choices = themeNodes.filter { it.config.getOrNull(SemanticsProperties.Role) == androidx.compose.ui.semantics.Role.RadioButton }
                    .associate {
                        checkNotNull(it.config.getOrNull(SemanticsProperties.Text)).single().text to
                            checkNotNull(it.config.getOrNull(SemanticsProperties.Selected))
                    }
                assertEquals(mapOf(
                    session.t("android.settings.themeSystem") to true,
                    session.t("theme.light") to false,
                    session.t("theme.dark") to false,
                ), choices)
            }
        } finally {
            state.close()
            phone.close()
            scope.cancel()
            http.close()
        }
    }

    @Test
    @Config(qualifiers = "ja-rJP-w360dp-h760dp-notnight-xhdpi")
    fun settingsTopShowsTheThemeNameInJapanese() = assertThemeLabels("ja", "settings-top-theme-dark-ja")

    @Test
    @Config(qualifiers = "en-rUS-w360dp-h760dp-notnight-xhdpi")
    fun settingsTopShowsTheThemeNameInEnglish() = assertThemeLabels("en", "settings-top-theme-dark-en")

    @Test fun appUpdateKeepsTheRailWithSettingsSelected() {
        val navigated = mutableListOf<TopPage>()
        val nodes = render("settings-app-update-tablet-rail-light") {
            zoo.android.update.UpdateSettings(androidx.compose.ui.platform.LocalContext.current, false, "ja", {}) { navigated += it }
        }
        assertSettingsSelected(nodes, navigated)
    }
}
