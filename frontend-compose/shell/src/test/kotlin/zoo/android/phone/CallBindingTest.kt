package zoo.android.phone

import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.runtime.SideEffect
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import kotlin.test.*
import kotlinx.coroutines.*
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.util.ReflectionHelpers
import zoo.Platform
import zoo.Repository
import zoo.Session
import zoo.android.*
import zoo.android.ui.AndroidUiAction
import zoo.phone.PhoneCall

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class CallBindingTest {
    @get:Rule val ui = createEmptyComposeRule()

    @Test fun settingsAndPipActionsBelongToTheVisibleWindowAndCurrentCall() {
        val activity = Robolectric.buildActivity(ComponentActivity::class.java).setup()
        val context = activity.get()
        val http = HttpClient(MockEngine { error("Offline call fixture") })
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
        val config = zoo.Config("https://zoo.test", "/api/shapes", "me", false)
        val platform = testAndroidPlatform(context, http, config)
        platform.online(false)
        platform.visible(true)
        val transport = object : Platform by platform {
            override suspend fun headers() = emptyMap<String, String>()
        }
        val app = Session(Repository(config, transport, http, scope, synchronize = false), scope, platform.env)
        val host = AndroidPhoneHost(context, app, http) {}
        val window = ConnectedScreenState(app, platform, host.controller)
        val pip = mutableListOf<String>()
        var backs = 0
        var settings = 0
        lateinit var binding: CallBinding
        fun active(id: String) {
            ReflectionHelpers.callInstanceMethod<Unit>(host.controller, "setCall",
                ReflectionHelpers.ClassParameter.from(PhoneCall::class.java, PhoneCall(id, "dm", "dm", "Bob", "active")))
        }
        try {
            window.overlay = "call"
            context.setContent {
                val current = rememberCallBinding(app, host.controller, window, window.navigation.environment(app.env),
                    0, true, { settings++ }, { pip += it }, { null }, { backs++ })
                SideEffect { binding = current }
            }
            ui.runOnIdle {
                assertEquals("call", binding.settings().settingsId)
                binding.dispatch(AndroidUiAction.OpenSetting("incoming-screen"))
                assertEquals(1, settings)
                val old = binding
                window.overlay = null
                window.overlay = "call"
                old.dispatch(AndroidUiAction.OpenSetting("call-audio"))
                assertEquals("call", window.overlay)
            }
            ui.runOnIdle { binding.dispatch(AndroidUiAction.OpenSetting("call-audio")) }
            ui.runOnIdle {
                assertEquals("call-audio", window.overlay)
                assertNotNull(binding.audioSettings().microphoneTest)
                active("first")
            }
            ui.runOnIdle {
                assertTrue(binding.showFull)
                assertNull(binding.audioSettings().microphoneTest)
                binding.back()
                assertEquals(1, backs)
                binding.dispatch(AndroidUiAction.FloatCall)
                assertEquals(listOf("first"), pip)
                binding.dispatch(AndroidUiAction.MinimizeCall)
            }
            ui.runOnIdle {
                assertFalse(binding.showFull)
                binding.restore()
            }
            ui.runOnIdle {
                assertTrue(binding.showFull)
                val previous = binding
                active("second")
                previous.dispatch(AndroidUiAction.HangUp)
                previous.dispatch(AndroidUiAction.FloatCall)
                assertEquals("second", host.controller.call?.id)
                window.navigation.visible = false
            }
            ui.runOnIdle {
                binding.back()
                binding.dispatch(AndroidUiAction.FloatCall)
                assertEquals(1, backs)
                assertEquals(listOf("first"), pip)
                window.navigation.visible = true
            }
            ui.runOnIdle {
                binding.dispatch(AndroidUiAction.FloatCall)
                assertEquals(listOf("first", "second"), pip)
            }
            context.setContent {}
            ui.runOnIdle {
                binding.dispatch(AndroidUiAction.HangUp)
                assertEquals("second", host.controller.call?.id)
            }
        } finally {
            window.close()
            host.close()
            scope.cancel()
            app.close()
            platform.close()
            http.close()
            activity.pause().stop().destroy()
        }
    }
}
