package zoo.crypto

import kotlinx.coroutines.flow.StateFlow

/** 画面は鍵の内容に触れず、開始時と同じストアが有効かを参照の同一性で確かめる。 */
interface ActiveKeyStore

interface DeviceEncryption {
    val readyStore: StateFlow<ActiveKeyStore?>
    val currentDeviceId: String?
    val setup: KeySetup?
    val revocation: DeviceRevocations?
    val sas: PeerVerification?
}

/** 画面の暗号設定を閉じても、ログアウトの確定まではアカウントの鍵を破棄しない。 */
interface AccountEncryption : DeviceEncryption {
    suspend fun prepareLogout(): Int
    fun revocationPendingForLogout(): Boolean
    suspend fun cancelLogout()
    suspend fun destroyForLogout()
}
