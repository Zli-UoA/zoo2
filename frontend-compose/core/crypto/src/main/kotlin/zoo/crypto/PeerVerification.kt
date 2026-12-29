package zoo.crypto

import kotlinx.coroutines.Deferred
import kotlinx.coroutines.flow.StateFlow
import zoo.crypto.ffi.SasPhase
import zoo.crypto.ffi.SasView

/** 検証が終わったあと、相手のマスター鍵への署名とピンの保存の状態（Web の `SasSaveState`）。 */
enum class SasSaveState {
    /** まだ（検証が終わっていない）。 */
    IDLE,

    /** 保存している（再認証を待っているあいだも含む）。 */
    SAVING,
    SAVED,

    /** 再認証できなかった、または古くなった。[PeerVerification.retrySave] で再認証し直して保存する。 */
    REAUTH,

    /** まだ再認証していない（QR を読み取った側）。[PeerVerification.retrySave] で再認証して保存する。 */
    LOGIN,
    FAILED,
}

/** 画面に出す誤り（Web の `SasErrorCode`）。 */
enum class SasErrorCode {
    /** 解錠していないので、受け入れられない。 */
    NEEDS_UNLOCK,

    /** 相手に送れなかった。 */
    SEND_FAILED,

    /** 相手からのメッセージを処理するための鍵を取れなかった（あとで試し直す）。 */
    RECEIVE_FAILED,
    FAILED,
}

/** 読み取った QR の結果。[RETRY] は、取りやめずに読み直す（別の QR、形が正しくない）。 */
enum class QrScanResult { ACCEPTED, RETRY }

/** 1 つの検証の表示（Web の `SasEntry`）。 */
data class SasEntry(
    val view: SasView,
    /** 処理か送信の途中。ボタンを押せなくする。 */
    val busy: Boolean = false,
    val save: SasSaveState = SasSaveState.IDLE,
    val error: SasErrorCode? = null,
) {
    /** 検証済みか、取りやめた。 */
    val finished: Boolean get() = view.finished
}

/** 検証済みか、取りやめた。 */
val SasView.finished: Boolean get() = phase == SasPhase.DONE || phase == SasPhase.CANCELLED

interface PeerVerification {
    val entries: StateFlow<List<SasEntry>>
    suspend fun request(userId: String): String
    suspend fun accept(txnId: String)
    suspend fun cancel(txnId: String)
    suspend fun startSas(txnId: String)
    suspend fun confirm(txnId: String, reauth: Deferred<String?>)
    suspend fun scanQr(txnId: String, bytes: ByteArray): QrScanResult
    suspend fun confirmQr(txnId: String, reauth: Deferred<String?>)
    suspend fun mismatch(txnId: String)
    suspend fun retrySave(txnId: String, reauth: Deferred<String?>)
    suspend fun dismiss(txnId: String)
}
