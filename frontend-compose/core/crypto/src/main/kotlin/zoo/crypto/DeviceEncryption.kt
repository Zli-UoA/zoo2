package zoo.crypto

import kotlinx.coroutines.flow.StateFlow

/** 画面は鍵の内容に触れず、開始時と同じストアが有効かを参照の同一性で確かめる。 */
interface ActiveKeyStore

enum class DeviceSetup { NotSetUp, Locked, Unlocked }

/** 鍵の実体や照合用の応答は画面へ出さない。端末名はこの表示だけで使う。 */
class DeviceOverview(val status: DeviceSetup, val devices: List<RevocationDevice>)
class DeviceChange(val revision: Long = 0, val removed: Set<String> = emptySet(), val denied: Boolean = false)

interface DeviceDirectory {
    val changes: StateFlow<DeviceChange>
    suspend fun read(store: ActiveKeyStore, connection: Int): DeviceOverview
    fun invalidate(removed: Set<String> = emptySet(), denied: Boolean = false)
}

interface DeviceEncryption {
    val directory: DeviceDirectory?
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
