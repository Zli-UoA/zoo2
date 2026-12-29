package zoo.android

import android.content.ClipData
import android.content.Context
import android.content.ContextWrapper
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import kotlin.test.*
import zoo.text

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [26, 28, 35])
class IncomingShareTest {
    private val app: Context get() = RuntimeEnvironment.getApplication()
    private val readable = Uri.parse("content://photos.example/photo/1")
    private val second = Uri.parse("content://photos.example/photo/2")
    private val recipient get() = object : ContextWrapper(app) {
        override fun checkUriPermission(uri: Uri, pid: Int, uid: Int, modeFlags: Int): Int =
            if (uri == readable || uri == second) PackageManager.PERMISSION_GRANTED else PackageManager.PERMISSION_DENIED
    }

    @Test @Config(sdk = [35])
    fun homeAcceptsTextAndPhotosButNotAPdfInAMixedShare() {
        val share = Intent(Intent.ACTION_SEND_MULTIPLE).setType("*/*")
            .putParcelableArrayListExtra(Intent.EXTRA_STREAM, arrayListOf(readable, second))
        val incoming = assertNotNull(recipient.incomingShare(share))
        assertFalse(incoming.canShareToHome { if (it == second) "application/pdf" else "image/png" })
        assertTrue(incoming.canShareToHome { "image/jpeg" })
        assertTrue(IncomingShare("本文", emptyList()).canShareToHome { null })
    }

    @Test fun acceptsTextAndKeepsClipOrderWithoutRepeatingImages() {
        val text = Intent(Intent.ACTION_SEND).putExtra(Intent.EXTRA_TEXT, "集合は北口です")
        val incoming = assertNotNull(recipient.incomingShare(text))
        assertEquals("集合は北口です", incoming.text)
        assertTrue(incoming.files.isEmpty())
        val clip = ClipData.newRawUri("写真", second).apply {
            addItem(ClipData.Item(readable))
            addItem(ClipData.Item(second))
        }
        val intent = Intent(Intent.ACTION_SEND_MULTIPLE).apply { clipData = clip }
        assertEquals(listOf(second, readable), recipient.incomingShare(intent)?.files)
    }

    @Test @Config(sdk = [35])
    fun directShareRequiresTheCurrentLoginAndJoinedChannelButKeepsThePayloadOnFallback() {
        val account = ShareAccount("https://zoo.test", "me")
        val store = PushBinding(app)
        val binding = store.bind(account.server, account.userId)
        val target = ConversationTarget(binding, java.util.UUID.randomUUID().toString())
        store.syncConversations(binding, mapOf(target.channel to ConversationKind.Direct))
        val intent = Intent(Intent.ACTION_SEND_MULTIPLE).setType("*/*")
            .putParcelableArrayListExtra(Intent.EXTRA_STREAM, arrayListOf(second, readable))
            .putExtra(Intent.EXTRA_SHORTCUT_ID, target.id)
        val share = assertNotNull(recipient.incomingShare(intent))
        assertEquals(target, share.target)
        assertEquals(listOf(second, readable), share.files)
        assertTrue(target.available(PushBinding(app), account))
        assertFalse(target.available(PushBinding(app), account.copy(server = "https://other.test")))
        val text = Intent(Intent.ACTION_SEND).putExtra(Intent.EXTRA_TEXT, "共有")
        fun receive(id: String) = assertNotNull(recipient.incomingShare(text.putExtra(Intent.EXTRA_SHORTCUT_ID, id)))
        assertEquals(target, receive(target.id).target)
        assertNull(receive(target.id + ":extra").target)
        store.syncConversations(binding, emptyMap())
        assertNull(receive(target.id).target)
        val next = store.bind(account.server, "other")
        store.syncConversations(next, mapOf(target.channel to ConversationKind.Direct))
        assertFalse(target.available(PushBinding(app), account))
        assertNull(receive(target.id).target)
        store.forgetAll()
        assertNull(receive(ConversationTarget(next, target.channel).id).target)
        assertEquals("共有", receive(target.id).text)
    }

    @Test fun refusesUnreadableAndPrivateContent() {
        for (uri in listOf(Uri.parse("file:///private.jpg"), Uri.parse("content://photos.example/unreadable"),
            Uri.parse("content://${app.packageName}.files/private"))) {
            assertNull(recipient.incomingShare(Intent(Intent.ACTION_SEND).putExtra(Intent.EXTRA_STREAM, uri)))
        }
    }
}
