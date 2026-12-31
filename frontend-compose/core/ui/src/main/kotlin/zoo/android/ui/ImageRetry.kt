package zoo.android.ui

import androidx.compose.foundation.layout.*
import androidx.compose.runtime.*
import androidx.compose.ui.graphics.ImageBitmap

val LocalTimelineImageRetry = staticCompositionLocalOf<suspend (TimelineMedia) -> ImageBitmap?> { { null } }
