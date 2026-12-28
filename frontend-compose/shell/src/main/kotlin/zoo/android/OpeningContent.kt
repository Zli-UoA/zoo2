package zoo.android

import androidx.activity.compose.BackHandler
import androidx.compose.runtime.Composable
import zoo.android.ui.*

@Composable
fun OpeningContent(
    page: OpeningPage, dark: Boolean, language: String, navigation: NavigationHistory, cancel: () -> Unit,
    showSaved: (() -> Unit)? = null,
) {
    val screen = when (page) {
        OpeningPage.Conversation -> AndroidScreen.OpeningConversation("launch", "Zoo", online = true, showSaved = showSaved)
        OpeningPage.Post -> AndroidScreen.PostLoading(online = true, failed = false,
            parent = topPage(navigation.current.path), showSaved = showSaved)
    }
    BackHandler(onBack = cancel)
    AndroidScreens(screen, dark, foreground = false, language = language, dispatch = { action ->
        when (action) {
            AndroidUiAction.Back -> cancel()
            is AndroidUiAction.Navigate -> {
                cancel()
                navigation.navigate(action.page.path())
            }
            else -> Unit
        }
    }) { _, _ -> }
}
