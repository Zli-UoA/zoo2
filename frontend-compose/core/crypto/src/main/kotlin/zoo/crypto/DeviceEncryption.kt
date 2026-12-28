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
