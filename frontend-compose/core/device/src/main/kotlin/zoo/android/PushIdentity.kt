package zoo.android

/** ログインし直すと同じサーバー、同じ利用者でも通知の登録は切り替わる。 */
data class PushIdentity(val server: String?, val user: String?, val binding: String?)
