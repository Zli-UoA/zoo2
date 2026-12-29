package zoo.android

import androidx.activity.compose.BackHandler
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.platform.LocalContext
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import zoo.DecodedImageCache
import zoo.PreviewData
import zoo.android.ui.*

@Composable
fun OpeningContent(
    page: OpeningPage, dark: Boolean, language: String, navigation: NavigationHistory, cancel: () -> Unit,
    cached: StartupFrame? = null, restoredImages: DecodedImageCache? = null,
    startupChannels: StartupDisplaySource? = null, restoring: Boolean = true,
    sessionActions: (@Composable (AndroidColors) -> Unit)? = null,
    cachedLinkPreviews: Map<String, PreviewData?> = emptyMap(),
    restoreLinkPreview: (suspend (String) -> Unit)? = null,
    selectPage: (TopPage) -> Unit = { cancel(); navigation.navigate(it.path()) },
) {
    val screen = cached?.screen ?: when (page) {
        OpeningPage.Conversation -> AndroidScreen.OpeningConversation("launch", "Zoo", online = true)
        OpeningPage.Post -> AndroidScreen.PostLoading(online = true, failed = false,
            parent = topPage(navigation.current.path))
    }
    BackHandler(onBack = cancel)
    val context = LocalContext.current
    val dispatch: (AndroidUiAction) -> Unit = { action ->
        when (action) {
            AndroidUiAction.Back -> cancel()
            is AndroidUiAction.Navigate -> selectPage(action.page)
            AndroidUiAction.LoadOlderPosts, AndroidUiAction.LoadOlderMessages,
            is AndroidUiAction.ProfileViewport, is AndroidUiAction.ViewedNotification -> Unit
            else -> if (cached != null) context.startupUnavailable(restoring)
        }
    }
    val lifecycle by LocalLifecycleOwner.current.lifecycle.currentStateFlow.collectAsState()
    val (load, image) = rememberStartupImages(startupChannels, cached?.account, restoredImages,
        lifecycle.isAtLeast(Lifecycle.State.STARTED))
    CompositionLocalProvider(
        LocalTimelineImage provides load,
        LocalCachedTimelineImage provides image,
        LocalSavedLinkPreviews provides cachedLinkPreviews,
        LocalRestoreLinkPreview provides restoreLinkPreview,
    ) {
        // 返信先の照合が済むまでは、オフライン復元と同じ閲覧専用のスレッドを使う。
        val visible = if (screen is AndroidScreen.Thread) screen.copy(readOnly = true) else screen
        AndroidScreens(visible, dark, foreground = false, language = language, dispatch = dispatch,
            sessionActions = sessionActions.takeIf { cached != null }) { _, _ -> }
    }
}
