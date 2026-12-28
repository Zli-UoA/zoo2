package zoo.android

/** 画面の寿命に合わせて認可タブの応答を受け取り、破棄する。 */
interface Reauthentication {
    suspend fun reauthenticate(): String
    fun deliver(uri: String): Boolean
    fun close()
}
