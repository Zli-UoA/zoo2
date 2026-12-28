package zoo.android

import androidx.compose.runtime.*
import zoo.*
import zoo.android.ui.*

/** 既知の暗号化を記録する操作は Main で行う。未確定の切り替えや別窓での観測も追う。 */
@Composable
fun rememberEncryptedIds(session: Session, channels: List<Row>): Set<String> {
    val initial = remember(session, ListRef(channels)) { session.encryptedChannelIds(channels) }
    return remember(session) { session.recordedEncryptedIds() }.collectAsState(initial).value
}
