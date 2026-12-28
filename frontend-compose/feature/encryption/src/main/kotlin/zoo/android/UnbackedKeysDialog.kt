package zoo.android

import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import zoo.Session
import zoo.android.ui.AndroidColors
import zoo.android.ui.UiIcon
import zoo.android.ui.ZooDialog

@Composable
fun UnbackedKeysDialog(session: Session, dark: Boolean, count: Int, answer: (Boolean) -> Unit) {
    val args = "count" to count.toString()
    val detail = when {
        count == REVOCATION_PENDING_PROMPT -> session.t("e2ee.logout.revocationDescription")
        count < 0 -> session.t("e2ee.logout.unknownDescription")
        count == 1 -> session.t("e2ee.logout.unbackedDescription_one", args)
        else -> session.t("e2ee.logout.unbackedDescription_other", args)
    }
    ZooDialog(
        AndroidColors(dark),
        destructive = true,
        onDismissRequest = { answer(false) },
        title = { Text(session.t(if (count == REVOCATION_PENDING_PROMPT) "e2ee.logout.revocationTitle" else "e2ee.logout.unbackedTitle")) },
        text = { Text(detail) },
        confirmButton = {
            DialogAction(session.t("e2ee.logout.confirm"), UiIcon.SignIn) {
                answer(true)
            }
        },
        dismissButton = {
            DialogAction(session.t("common.cancel"), UiIcon.Close) {
                answer(false)
            }
        },
    )
}
