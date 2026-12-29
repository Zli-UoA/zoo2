package zoo.crypto

import kotlinx.coroutines.flow.StateFlow
import zoo.crypto.ffi.ResignNote
import zoo.crypto.ffi.RevocationScope
import zoo.crypto.ffi.RevocationSummary

/** 失効の誤り（Web の `RevocationConflictError` など）。 */
sealed class RevocationException(message: String) : Exception(message) {
    /**
     * 直前の再認証が要る（403 `E2EE_REAUTH_REQUIRED`）。保存した段は残るので、再認証してから
     * [DeviceRevocations.continueRevocation] を呼び直す（同じ鍵で続ける）。
     */
    class ReauthRequired : RevocationException("再認証が必要です")

    /**
     * 別の端末の失効やリセットと入り混じった（409。`code` は `E2EE_SSSS_CONFLICT`、`E2EE_CROSS_SIGNING_CONFLICT`、
     * `E2EE_WRONG_BACKUP_VERSION` など）。[DeviceRevocations.abandon] で記録を捨て、SSSS を開け直してやり直す。
     */
    class Conflict(val code: String) : RevocationException("別の端末の失効と入り混じりました（$code）")

    /**
     * サーバーの鍵が SSSS の鍵と違う（始めるときの不一致、または保存のあとの読み直しの不一致）。記録を捨て、
     * SSSS を開け直してやり直す（端末だけの失効で始められないときは 1〜5 を選ぶ）。
     */
    class ServerKeyMismatch(message: String) : RevocationException(message)

    /** 終わっていない失効があるので、新しい失効を始めない。続けるか、[DeviceRevocations.abandon] で捨ててから始める。 */
    class Pending : RevocationException("終わっていない失効があります")

    /** 実行を始めた（続けようとした・捨てようとした）失効と、暗号ストアの失効が違う。何も変えていない。 */
    class Changed : RevocationException("実行を始めた失効が、別の失効に置き換わりました")

    /** 続ける失効がない（終えたか、捨てた）。あるいは、アプリを開き直したので [DeviceRevocations.resume] から続ける。 */
    class NothingToContinue : RevocationException("続ける失効がありません")

    /** SSSS を開けていない（[DeviceRevocations.openSecretStorage] を先に呼ぶ）。 */
    class SecretStorageNotOpened : RevocationException("SSSS を開けていません")
}

/** 端末一覧の 1 行（Web の `DeviceView`）。 */
data class RevocationDevice(
    val deviceId: String,
    /** 端末名。攻撃者も付けられるので、端末を見分ける根拠にしない（登録日時と最後に使った日時を並べる）。 */
    val displayName: String?,
    val createdAt: String,
    val lastSeenAt: String?,
    val current: Boolean,
    /** 今の自己署名鍵の署名があるか（なければ、解錠し直すまで鍵が届かない）。 */
    val signed: Boolean,
)

/** [DeviceRevocations.resume] の結果（Web の `ResumeResult`）。 */
sealed interface RevocationResume {
    /** 記録した段から続ける（[DeviceRevocations.continueRevocation] を呼ぶ）。 */
    data class Resumed(val summary: RevocationSummary) : RevocationResume

    /**
     * 1〜5 を SSSS の保存の前に止めたので、最初からやり直す。記録は捨てたが、範囲と削除した端末は引き継ぐ
     * （範囲を黙って端末だけに縮めないため）。SSSS を開け直して [DeviceRevocations.begin] を呼ぶ。
     */
    data class Restart(val scope: RevocationScope, val deletedDevices: List<String>) : RevocationResume

    /**
     * 別の端末が SSSS を作り直したので続けられない。記録は残る。「やり直す」では、この失効（[revocationId]）の
     * 記録だけを [DeviceRevocations.abandon] で捨ててから、同じ範囲と端末で始め直す。
     */
    data class Conflict(
        val revocationId: String,
        val scope: RevocationScope,
        val deletedDevices: List<String>,
    ) : RevocationResume
}

/** 署名し直さなかった（または記録のピンで置き換えた）相手と理由（失効の画面の一覧）。 */
data class NotResignedUser(val userId: String, val reasons: List<ResignNote>)

/** 失効の画面に出す、署名し直さなかった相手の一覧（`user_id` の順）。 */
fun RevocationSummary.notResignedUsers(): List<NotResignedUser> =
    notes.entries.filter { it.value.isNotEmpty() }.sortedBy { it.key }.map { NotResignedUser(it.key, it.value) }

/** [DeviceRevocations.continueRevocation] の結果（Web の `RevocationResult`）。 */
data class RevocationResult(
    val summary: RevocationSummary,
    /** 新しい自己署名鍵で署名されていない自分の端末（解錠し直すまで鍵が届かない。見覚えがなければ削除を勧める）。 */
    val unsignedDevices: List<RevocationDevice>,
    /** 新しい版に移せなかった行の数。 */
    val droppedSessions: Long,
)

/**
 * AuthZ で利用者に行ってもらう手順（docs/e2ee.md の「失効の手順」の【決定】(1)〜(5)）。今の AuthZ では
 * クライアントからセッションとトークンを失効できないので、失効とリセットの画面で、始める前に [BEFORE]、
 * 終えたあとに [AFTER] を、[AuthzRevocationUrls] へのリンクと一緒に出す。値は翻訳キー（Web の `AuthzSteps`）。
 */
enum class AuthzRevocationStep(val translationKey: String) {
    /** (1) 再認証から 5 分以内に、ほかのセッションをすべて失効する（`/settings/security`）。 */
    REVOKE_SESSIONS("e2ee.authz.revokeSessions"),

    /** (2) 現在のセッションを残したまま、すべての client のサービス接続を停止する（`/settings/services`）。 */
    DISCONNECT("e2ee.authz.disconnect"),

    /** (4) E2EE の手順の途中の再認証でトークンが発行されうるので、もう一度サービス接続を停止する。 */
    DISCONNECT_AGAIN("e2ee.authz.disconnectAgain"),

    /** (5) 最後に、現在のセッションからサインアウトする。 */
    SIGN_OUT("e2ee.authz.signOut");

    companion object {
        /** 失効を始める前に済ませてもらう手順（済ませたことを確かめてから進める）。 */
        val BEFORE = listOf(REVOKE_SESSIONS, DISCONNECT)

        /** 失効を終えたあとに行ってもらう手順。 */
        val AFTER = listOf(DISCONNECT_AGAIN, SIGN_OUT)
    }
}

/** AuthZ のセッション（`/settings/security`）とサービス接続（`/settings/services`）の画面の URL。 */
data class AuthzRevocationUrls(val security: String, val services: String) {
    companion object {
        /** issuer（例：`https://account.zli.works/api/auth`）と同じ origin の画面（Web の `accountRevocationUrls`）。 */
        fun fromIssuer(issuer: String): AuthzRevocationUrls? =
            try {
                val url = java.net.URI(issuer)
                if (url.scheme == null || url.host == null) {
                    null
                } else {
                    val origin = "${url.scheme}://${url.rawAuthority}"
                    AuthzRevocationUrls("$origin/settings/security", "$origin/settings/services")
                }
            } catch (_: java.net.URISyntaxException) {
                null
            }
    }
}

interface DeviceRevocations {
    val userId: String
    val summary: StateFlow<RevocationSummary?>
    suspend fun status(): RevocationSummary?
    suspend fun loadDevices(currentDeviceId: String?): List<RevocationDevice>
    suspend fun openSecretStorage(method: UnlockMethod)
    suspend fun deleteSelectedDevices(deviceIds: List<String>)
    suspend fun resume(expectedId: String? = null): RevocationResume
    suspend fun begin(scope: RevocationScope, deletedDevices: List<String>): RevocationSummary
    suspend fun newRecoveryKey(): String
    suspend fun addPasskey(client: PasskeyClient, rpId: String, label: String?)
    suspend fun continueRevocation(
        reauth: String?,
        reauthenticate: (suspend () -> String?)? = null,
        expectedId: String? = null,
        onProgress: (RevocationSummary) -> Unit = {},
    ): RevocationResult
    suspend fun abandon(expectedId: String? = null)
    fun dispose()
}
