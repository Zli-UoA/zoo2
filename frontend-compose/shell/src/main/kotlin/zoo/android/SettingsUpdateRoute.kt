package zoo.android

import androidx.compose.runtime.*
import androidx.compose.ui.platform.LocalContext
import zoo.Environment

@Composable
internal fun SettingsUpdateRoute(state: ConnectedScreenState, visit: SettingsVisit, env: Environment, back: () -> Unit) {
    key(state, visit) {
        val visible by rememberUpdatedState(env.visible)
        fun current() = visible && visit.current(state) && visit.page == "app-update"
        zoo.android.update.UpdateSettings(LocalContext.current, env.dark, env.locale, env.visible, ::current,
            { if (current()) back() }, { if (current()) state.navigateTab(it) })
    }
}
