package zoo.android

import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Process
import androidx.core.content.IntentCompat
import androidx.core.content.pm.ShortcutManagerCompat
import androidx.compose.foundation.layout.*
import androidx.compose.runtime.*
import zoo.*

private fun Context.shareTarget(intent: Intent): ConversationTarget? {
    if (android.os.Build.VERSION.SDK_INT < 30) return null
    val id = intent.getStringExtra(ShortcutManagerCompat.EXTRA_SHORTCUT_ID) ?: return null
    val store = PushBinding(this)
    val binding = store.identity().binding ?: return null
    val target = ConversationTarget(binding, id.substringAfterLast(':'))
    return target.takeIf { it.id == id && isCanonicalUuid(it.channel) && store.canShare(it) }
}

internal fun Context.incomingShare(intent: Intent): IncomingShare? {
    val files = when (intent.action) {
        Intent.ACTION_SEND -> listOfNotNull(IntentCompat.getParcelableExtra(intent, Intent.EXTRA_STREAM, Uri::class.java))
        Intent.ACTION_SEND_MULTIPLE -> IntentCompat.getParcelableArrayListExtra(intent, Intent.EXTRA_STREAM, Uri::class.java).orEmpty()
        else -> return null
    }.ifEmpty {
        val clip = intent.clipData
        (0 until (clip?.itemCount ?: 0)).mapNotNull { clip?.getItemAt(it)?.uri }
    }.distinct()
    if (files.size > MAX_ATTACHMENTS || files.any { uri ->
        uri.scheme != "content" || uri.authority.orEmpty().substringAfterLast('@').startsWith("$packageName.") ||
            checkUriPermission(uri, Process.myPid(), Process.myUid(), Intent.FLAG_GRANT_READ_URI_PERMISSION) != PackageManager.PERMISSION_GRANTED
    }) return null
    val text = intent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString().orEmpty()
    return IncomingShare(text, files, shareTarget(intent), intent.type?.startsWith("image/") == true,
        directRequested = intent.hasExtra(ShortcutManagerCompat.EXTRA_SHORTCUT_ID),
        access = PushBinding(applicationContext))
        .takeIf { text.isNotBlank() || files.isNotEmpty() }
}
