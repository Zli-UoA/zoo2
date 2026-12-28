package zoo.android

import androidx.compose.foundation.layout.*
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import zoo.*
import zoo.android.ui.*

@Composable
fun EncryptDmConfirmDialog(
    colors: AndroidColors,
    title: String,
    description: String,
    points: List<String>,
    confirmLabel: String,
    cancelLabel: String,
    busy: Boolean = false,
    onDismiss: () -> Unit,
    onConfirm: () -> Unit,
) {
    ZooDialog(
        colors,
        onDismissRequest = onDismiss,
        title = { Text(title) },
        text = {
            Column {
                Text("$description\n\n${points.joinToString("\n") { "• $it" }}")
            }
        },
        confirmButton = { DialogAction(confirmLabel, UiIcon.Lock, enabled = !busy, click = onConfirm) },
        dismissButton = { DialogAction(cancelLabel, UiIcon.Close, enabled = !busy, click = onDismiss) },
    )
}
