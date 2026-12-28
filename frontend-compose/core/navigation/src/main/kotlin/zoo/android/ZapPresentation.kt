package zoo.android

import androidx.compose.runtime.*
import kotlinx.coroutines.launch
import zoo.*
import zoo.android.ui.*

/** ホームからの起動と App Link からの起動を、同じダイアログで扱う。 */
class ZapPresentation {
    var visible by mutableStateOf(false)
        private set
    var launch by mutableStateOf<ZapLaunchLink?>(null)
        private set

    fun open(link: ZapLaunchLink? = null) {
        launch = link
        visible = true
    }

    fun close() {
        visible = false
        launch = null
    }
}
