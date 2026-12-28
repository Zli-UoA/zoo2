package zoo.crypto

import kotlinx.serialization.json.JsonObject
import zoo.crypto.ffi.SetupSession

/** 今の状態（React の `E2eeStatus`、TUI の `E2eeStatus` と同じ）。 */
sealed interface E2eeStatus {
    /** SSSS がまだない。初回設定を始める。 */
    data object NotSetUp : E2eeStatus

    /** SSSS はあるが、この端末は解錠していない。 */
    data class Locked(val reason: LockReason, val storage: JsonObject) : E2eeStatus

    /** 解錠済み。 */
    data class Unlocked(val storage: JsonObject) : E2eeStatus
}

enum class LockReason {
    /** まだ解錠していない（新しい端末）。 */
    NEW,

    /** 解錠済みの端末が、初回設定の途中で止まったのを見つけた。SSSS を開け直して続ける。 */
    RESUME,

    /** 暗号ストアの鍵とサーバーの鍵が違う（失効のあとか、改ざん）。 */
    MISMATCH,
}

/** 初回設定と解錠の誤り。 */
sealed class E2eeSetupException(message: String) : Exception(message) {
    /** 直前の再認証が要る（403 `E2EE_REAUTH_REQUIRED`）。同じ鍵のまま、再認証してやり直す。 */
    class ReauthRequired : E2eeSetupException("再認証が必要です")

    /** 別の端末が先に初回設定を始めた（409 `E2EE_SSSS_CONFLICT`）。手元の鍵を捨てる。表示したリカバリーキーは使えない。 */
    class Conflict : E2eeSetupException("別の端末が先に初回設定を始めました")

    /** サーバーの鍵が SSSS の鍵と違う（失効が途中か、SSSS が書き換えられた）。 */
    class ServerKeyMismatch(message: String) : E2eeSetupException(message)

    /** SSSS がまだない（解錠するものがない）。 */
    class NoSecretStorage : E2eeSetupException("暗号化はまだ設定されていません")
}

/** [KeySetup.uploadKeyBackup] の結果。 */
sealed interface BackupUploadResult {
    data class Done(val uploaded: Int) : BackupUploadResult

    /** 今の版を使えない（署名がない、SSSS の鍵と違う、巻き戻りなど）。送っていない。 */
    data class Rejected(val reason: String) : BackupUploadResult

    /** サーバーが拒んだ（409 `E2EE_WRONG_BACKUP_VERSION` か `E2EE_SSSS_CONFLICT`）。 */
    data class Conflict(val code: String) : BackupUploadResult
}

/** [KeySetup.unlock] の結果。 */
class Unlocked(
    /** 開けた SSSS（続きの保存に使う）。使い終わったら `close()` する。 */
    val session: SetupSession,
    val secretsRevision: Long?,
    /** 続きの保存（初回設定の再開でクロス署名鍵がない）に再認証が要る。`false` なら最後まで保存してある。 */
    val needsReauth: Boolean,
)

/** 解錠の手段。 */
sealed interface UnlockMethod {
    data class Recovery(val recoveryKey: String) : UnlockMethod

    /** パスキー。`rpId` は issuer のホスト名。 */
    data class Passkey(val client: PasskeyClient, val rpId: String) : UnlockMethod
}

interface KeySetup {
    suspend fun loadStatus(): E2eeStatus
    fun begin(): zoo.crypto.ffi.SetupStart
    suspend fun addSetupPasskey(session: SetupSession, client: PasskeyClient, rpId: String, label: String?)
    suspend fun completeSetup(session: SetupSession, reauth: String?)
    suspend fun saveRemaining(session: SetupSession, secretsRevision: Long?, reauth: String?)
    suspend fun unlock(method: UnlockMethod): Unlocked
    suspend fun uploadKeyBackup(): BackupUploadResult
    suspend fun importKeyBackup(reloadCompletedVersion: Boolean = false): Int
}
