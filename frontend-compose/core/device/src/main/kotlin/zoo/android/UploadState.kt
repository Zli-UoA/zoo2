package zoo.android

import androidx.compose.runtime.MutableState
import zoo.Row
import zoo.Session

/** 同じログイン中は、ウィンドウの再作成をまたいで送信状況を表示する。 */
interface UploadState {
    val running: Boolean
    val completed: Int
    val error: MutableState<String?>
    val current: Row?
    val cancelling: Boolean
    fun cancel(app: Session, id: String)
    fun start(app: Session, send: suspend ((Row) -> Unit) -> Unit)
}
