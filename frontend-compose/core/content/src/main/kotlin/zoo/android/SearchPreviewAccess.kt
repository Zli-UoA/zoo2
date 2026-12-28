package zoo.android

import zoo.*
import zoo.android.ui.*

/** 検索から開いた画像を、権限と親メッセージの更新に合わせて閉じるための判定。 */
interface SearchPreviewAccess {
    fun canKeepMediaPreview(selection: TimelineMediaSelection): Boolean
    fun unavailable(selection: TimelineMediaSelection, message: LinkedMessageState): Boolean
}
