package zoo.android.ui

import androidx.compose.foundation.ScrollState
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.layout.boundsInRoot
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.unit.sp

@Composable
fun SettingsPage(
    groups: List<SettingsGroup>,
    colors: AndroidColors,
    open: (String) -> Unit,
    toggle: (String, Boolean) -> Unit,
    title: String = androidLabel("settings.navTitle", "設定"),
    onBack: (() -> Unit)? = null,
    scopeNote: String? = null,
    position: SettingsPosition? = null,
    header: (@Composable () -> Unit)? = null,
    sessionActions: (@Composable (ScrollState, Rect?) -> Unit)? = null,
) {
    SettingsFrame(title, colors, onBack, position = position) {
        val active = LocalPageActive.current
        val initialScroll = remember(position) { position?.scroll ?: 0 }
        val scroll = rememberScrollState(initialScroll)
        if (active && position != null) DisposableEffect(position, scroll) {
            val stopTracking = position.trackScroll(scroll)
            onDispose { stopTracking() }
        }
        var viewport by remember { mutableStateOf<Rect?>(null) }
        Column(
            Modifier.fillMaxSize()
                .then(if (sessionActions == null) Modifier else Modifier.onGloballyPositioned { viewport = it.boundsInRoot() })
                .verticalScroll(scroll)
                .padding(SettingsDesign.inset),
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            Column(Modifier.widthIn(max = SettingsDesign.maxWidth).fillMaxWidth()) {
                scopeNote?.let {
                    Text(it, Modifier.padding(start = SettingsDesign.inset, end = SettingsDesign.inset, bottom = SettingsDesign.labelGap),
                        color = colors.secondary, fontSize = 13.sp)
                }
                Column(verticalArrangement = Arrangement.spacedBy(SettingsDesign.sectionGap)) {
                    header?.invoke()
                    for (group in groups) key(group.title) { SettingsGroupColumn(group, colors, open, toggle) }
                    sessionActions?.invoke(scroll, viewport)
                }
            }
        }
    }
}
