package zoo.crypto

/** 再認証の失敗。 */
class ReauthException(
    val reason: Reason, message: String,
    /** ID トークンの検証で受け付けなかった理由（[Reason.INVALID_ID_TOKEN] のとき）。画面の表示言語の文言を選ぶのに使う。 */
    val idTokenProblem: IdTokenProblem? = null,
) : Exception(message) {
    /** ID トークンを受け付けなかった理由（Web の `auth.oidcErrors.*` と同じ分け方）。 */
    enum class IdTokenProblem { MALFORMED, ISSUER_MISMATCH, AUDIENCE_MISMATCH, EXPIRED, NONCE_MISMATCH }

    enum class Reason {
        /** AuthZ がエラーを返した、または利用者が取り消した。 */
        DENIED,

        /** 時間内に終わらなかった。 */
        TIMEOUT,

        /** ブラウザーを開けなかった。 */
        BROWSER_UNAVAILABLE,

        INVALID_CALLBACK,
        CALLBACK_VERIFICATION_FAILED,
        CANCELLED,

        /** ID トークンを受け付けられない（iss、aud、exp、nonce の不一致など）。 */
        INVALID_ID_TOKEN,
    }
}
