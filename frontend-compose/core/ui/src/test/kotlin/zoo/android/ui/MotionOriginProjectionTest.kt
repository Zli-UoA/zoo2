package zoo.android.ui

import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.Size
import kotlin.test.Test
import kotlin.test.assertEquals

class MotionOriginProjectionTest {
    @Test fun rowOutsideTheDetailPaneProjectsToItsNearestEdges() {
        assertEquals(Rect(0f, 32f, 1f, 80f), projectMotionOrigin(
            Rect(-224f, 32f, -8f, 80f), Size(420f, 600f),
        ))
        assertEquals(Rect(419f, 0f, 420f, 1f), projectMotionOrigin(
            Rect(460f, -90f, 540f, -42f), Size(420f, 600f),
        ))
    }
}
