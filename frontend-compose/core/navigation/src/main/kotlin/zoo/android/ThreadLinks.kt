package zoo.android

import androidx.compose.runtime.*
import zoo.*

fun showCachedRepliesForThreadLink(
    thread: String?, linkedThread: String?, linkedMessage: String?, focusMessage: String?, rows: List<Row>,
): Boolean = thread != null && linkedThread == thread && linkedMessage != null &&
    (focusMessage == linkedMessage || linkedMessage == thread &&
        rows.any { it.text("id") == thread && it.present("deleted_at") })
