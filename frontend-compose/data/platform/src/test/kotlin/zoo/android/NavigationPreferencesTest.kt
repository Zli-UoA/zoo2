package zoo.android

import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import kotlinx.coroutines.awaitCancellation
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import zoo.android.ui.TopPage

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class NavigationPreferencesTest {
    @Test fun migratingDisabledHomeKeepsTheTabOrderAndAllowsShowingHomeAgain() {
        val controller = Robolectric.buildActivity(android.app.Activity::class.java).setup()
        val activity = controller.get()
        val prefs = activity.getSharedPreferences("preferences", 0)
        val http = HttpClient(MockEngine { awaitCancellation() })
        try {
            prefs.edit()
                .putBoolean("zoo.home.visible", false)
                .putString("navigation-order", "Search,Home,Channels")
                .putStringSet("navigation-hidden", setOf("Search"))
                .putString("navigation-start", "Home")
                .commit()
            val platform = testAndroidPlatform(activity, http, zoo.Config("https://zoo.example", "/api/shapes", "me", false))
            val migrated = prefs.navigationTabs()
            assertEquals(listOf(TopPage.Search, TopPage.Home, TopPage.Channels), migrated.order.take(3))
            assertEquals(setOf(TopPage.Search, TopPage.Home), migrated.hidden)
            assertEquals(TopPage.Channels, migrated.start)
            assertEquals(TopPage.Home, migrated.shortcut("open-tab:Home"))
            assertTrue(platform.env.homeVisible)
            assertFalse(prefs.contains("zoo.home.visible"))

            platform.saveTabs(migrated.toggle(TopPage.Home))
            val restored = prefs.navigationTabs()
            assertEquals(migrated.order, restored.order)
            assertEquals(setOf(TopPage.Search), restored.hidden)
            assertEquals(TopPage.Channels, restored.initial())
        } finally {
            http.close()
            controller.pause().stop().destroy()
        }
    }

    @Test fun invalidPreferenceTypesDoNotDiscardValidTabOrder() {
        val prefs = org.robolectric.RuntimeEnvironment.getApplication().getSharedPreferences("preferences", 0)
        prefs.edit().putString("navigation-order", "Search,Channels,Home")
            .putString("navigation-hidden", "Bubble").putString("navigation-start", "Removed").commit()
        assertEquals(TopPage.Search, prefs.navigationTabs().initial())
        prefs.edit().remove("navigation-start").commit()
        assertEquals(TopPage.Home, prefs.navigationTabs().initial())
        prefs.edit().putInt("navigation-order", 1).putBoolean("navigation-start", true)
            .putStringSet("navigation-hidden", setOf("Home")).commit()
        assertEquals(TopPage.Channels, prefs.navigationTabs().initial())
    }
}
