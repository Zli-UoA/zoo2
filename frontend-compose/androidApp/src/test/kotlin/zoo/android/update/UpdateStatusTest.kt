package zoo.android.update

import android.content.Context
import kotlin.test.*
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class UpdateStatusTest {
    private val context = org.robolectric.RuntimeEnvironment.getApplication() as Context
    private fun language(locale: String) = context.getSharedPreferences("preferences", 0).edit().putString("locale", locale).commit()

    /** 更新の結果はキーと引数で保存し、表示言語を変えたら読み直したときにその言語になる。 */
    @Test fun savedStatusFollowsTheCurrentLanguage() {
        val prefs = UpdatePreferences(context)
        language("ja")
        prefs.status("android.update.upToDate", "version" to "1.2.3")
        assertEquals("最新です (1.2.3)", prefs.status)
        language("en")
        assertEquals("Up to date (1.2.3)", prefs.status)
        // 失敗の理由も、表示するときの言語で訳す。
        prefs.setStatus(UpdateStatus.failed(UpdateStateException("android.update.apkHttpError", listOf("status" to "404"))))
        assertEquals("Couldn't update: Can't get the APK (HTTP 404)", prefs.status)
        language("ja")
        assertEquals("更新できませんでした: APK を取得できません (HTTP 404)", prefs.status)
        // 翻訳キーでない失敗は、メッセージをそのまま出す。
        prefs.setStatus(UpdateStatus.failed(IllegalStateException("disk full")))
        assertEquals("更新できませんでした: disk full", prefs.status)
    }

    /** 旧版が文のまま保存した状態は訳し直せないので、文は出さずに「表示できない」と伝え、次の書き込みで消す。 */
    @Test fun legacyTranslatedStatusIsNotShown() {
        language("en")
        prefs().values.edit().clear().commit()
        assertEquals("Updates haven't been checked yet", prefs().status)
        prefs().values.edit().putString("status", "最新です (1.0.0)").commit()
        assertEquals("The previous check result can't be shown. Check for updates again.", prefs().status)
        prefs().status("android.update.checking")
        assertNull(prefs().values.getString("status", null))
    }

    private fun prefs() = UpdatePreferences(context)
}
