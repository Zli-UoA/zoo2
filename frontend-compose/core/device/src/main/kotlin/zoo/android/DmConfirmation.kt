package zoo.android

import zoo.Row

sealed interface DmConfirmation {
    data class Create(val targets: Set<String>) : DmConfirmation
    data class Existing(val id: String) : DmConfirmation
}

interface EncryptionWindow {
    val navigation: NavigationHistory
    val saving: Boolean
    val dmTargets: Set<String>
    var confirmingEncryptDm: DmConfirmation?
    fun dmEncryptionOption(users: Map<String, Row>): Boolean?
    fun canEncryptDm(channel: Row, members: List<Row>, users: Map<String, Row>): Boolean
}
