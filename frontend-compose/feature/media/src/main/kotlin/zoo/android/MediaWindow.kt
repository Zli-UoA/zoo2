package zoo.android

import androidx.compose.runtime.*
import zoo.*
import zoo.android.ui.*

interface MediaWindow {
    val navigation: NavigationHistory
    val attachments: AttachmentActions
    var mediaPreview: TimelineMediaSelection?
    var documentPreview: DocumentSource?
    fun canKeepMediaPreview(selection: TimelineMediaSelection): Boolean
    fun dismissDeniedVideo(selection: TimelineMediaSelection)
    fun dismissUnavailableSearchPreview(selection: TimelineMediaSelection, message: LinkedMessageState)
    fun openPdfExternally(source: DocumentSource.Signed)
}
