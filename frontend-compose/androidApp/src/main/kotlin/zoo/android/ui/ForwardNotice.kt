package zoo.android.ui

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.sp

internal val LocalForwardedMessage = staticCompositionLocalOf<(@Composable (String, AndroidColors) -> Unit)?> { null }

@Composable
internal fun ForwardNotice(
    label: String,
    colors: AndroidColors,
    retryLabel: String? = null,
    retry: (() -> Unit)? = null,
) {
    Column(Modifier.fillMaxWidth().padding(vertical = AndroidControlSize.entryCardVerticalInset)
        .entryCardSurface(colors).padding(AndroidControlSize.compactTextInset)) {
        Text(label, color = colors.secondary, fontSize = 14.sp)
        if (retry != null && retryLabel != null) {
            TextButton(onClick = retry) { Text(retryLabel) }
        }
    }
}
