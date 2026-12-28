package zoo.crypto

import zoo.crypto.ffi.PasskeySlot

/**
 * パスキー（WebAuthn の PRF）で SSSS の鍵スロットを作り、開ける（docs/e2ee.md の「パスキーと Related Origin
 * Requests」。#360）。React の `passkey.ts` と同じ要求を、Android の Credential Manager の JSON の形で作る。
 *
 * - RP ID は AuthZ のホスト（ログインに使う issuer のホスト名。本番は `account.zli.works`）。Android アプリが
 *   この RP ID のパスキーを使うには、AuthZ の `/.well-known/assetlinks.json` でアプリを関連付ける（AuthZ#96）。
 * - アサーションはどこにも送らない。目的は PRF 出力だけ。
 */
enum class PasskeyError {
    /** 利用者が操作を取り消した。 */
    CANCELLED,

    NO_CREDENTIAL,

    /** 認証器か Credential Manager が PRF に対応していない（PRF の結果がない）。 */
    PRF_UNSUPPORTED,

    /** このアプリから RP ID のパスキーを使えない（assetlinks の関連付けがない）。 */
    ORIGIN_NOT_ALLOWED,

    /** 返ったパスキーに対応するスロットがない。 */
    NO_SLOT,

    UNKNOWN,
}

class PasskeyException(val error: PasskeyError, message: String, cause: Throwable? = null) : Exception(message, cause)

/** PRF の結果。`prfOutput`（32 バイト）は使い終わったら呼び出し側が 0 で埋める。 */
class PrfResult(
    /** base64url（パディングなし）の `rawId`。 */
    val credentialId: String,
    val prfOutput: ByteArray,
)

/** Credential Manager で PRF を評価する（アプリ側で実装する。単体テストでは差し替える）。 */
interface PasskeyClient {
    /** 鍵スロットを足すために、利用者が選んだパスキーで PRF を評価する（`allowCredentials` は空）。 */
    suspend fun prfForNewSlot(rpId: String, prfSalt: ByteArray): PrfResult

    /** 既存のパスキーのスロットで PRF を評価する（解錠）。 */
    suspend fun prfForUnlock(rpId: String, slots: List<PasskeySlot>): PrfResult
}
