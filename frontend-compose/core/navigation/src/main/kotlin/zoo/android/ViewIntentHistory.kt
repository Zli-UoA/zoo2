package zoo.android

import android.content.Intent
import android.net.Uri
import android.os.Bundle
import androidx.compose.material3.*
import androidx.compose.runtime.*
import io.ktor.http.*
import kotlinx.coroutines.*
import zoo.*

class ViewIntentHistory {
    private var shareConsumed = false
    private var consumedViewUrl: String? = null
    private var consumedAction: String? = null

    // Only Activity restoration can replay a consumed link. A new Intent always starts fresh.
    fun receive(intent: Intent, savedState: Bundle? = null): Boolean {
        if (savedState != null) shareConsumed = savedState.getBoolean("shareConsumed")
        consumedViewUrl = savedState?.getString("consumedViewUrl")
        consumedAction = savedState?.getString("consumedAction")
        if (intent.action == Intent.ACTION_SEND || intent.action == Intent.ACTION_SEND_MULTIPLE) {
            if (savedState == null) shareConsumed = false
            return !shareConsumed
        }
        if (intent.action != Intent.ACTION_VIEW) return consumedAction == null || intent.action != consumedAction
        return consumedViewUrl == null || consumedViewUrl != intent.dataString
    }

    fun save(outState: Bundle) {
        outState.putBoolean("shareConsumed", shareConsumed)
        outState.putString("consumedViewUrl", consumedViewUrl)
        outState.putString("consumedAction", consumedAction)
    }

    fun consumeShare() { shareConsumed = true }

    fun consume(intent: Intent) {
        consumedAction = intent.action
        consumedViewUrl = intent.dataString?.takeIf { intent.action == Intent.ACTION_VIEW && it.length <= 4096 }
    }

    fun openGuide(intent: Intent, guide: Uri, open: (Uri) -> Boolean): Boolean {
        if (!open(guide)) return false
        consume(intent)
        return true
    }
}
