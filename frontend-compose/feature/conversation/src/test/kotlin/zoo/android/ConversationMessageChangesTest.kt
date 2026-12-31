package zoo.android

import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.*
import io.ktor.http.*
import kotlin.test.*
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.test.*
import zoo.*
import zoo.android.ui.*

class ConversationMessageChangesTest {
    private val message = obj("id" to "first", "channel_id" to "room")
    private val requests = mutableListOf<String>()
    private val invalidated = mutableListOf<String>()
    private val platform = SessionTestPlatform()

    private fun withMessages(test: suspend (Session, ConversationMessages) -> Unit) = runTest {
        val config = Config("https://zoo.test", "/api/shapes", "me", false)
        val http = HttpClient(MockEngine(MockEngineConfig().apply {
            dispatcher = StandardTestDispatcher(testScheduler)
            addHandler { request ->
                val path = request.url.encodedPath
                val query = request.url.parameters["emoji"]?.let { "?emoji=$it" }.orEmpty()
                val body = request.body.toByteArray().decodeToString()
                requests += "${request.method.value} $path$query $body".trimEnd()
                respond("{}", headers = headersOf(HttpHeaders.ContentType, "application/json"))
            }
        }))
        val repository = Repository(config, platform, http, backgroundScope, synchronize = false,
            initialUsers = listOf(obj("id" to "id-mika", "user_name" to "mika")))
        val session = Session(repository, backgroundScope, Environment())
        try {
            test(session, ConversationMessages(session) { invalidated += it })
        } finally {
            session.close()
            http.close()
        }
    }

    @Test fun aRepeatedReactionUsesTheOriginalChoiceEvenWhenTheChipIsSelected() = withMessages { _, messages ->
        val emoji = "a&b+🎉"
        val reaction = TimelineReaction(emoji, "お祝い", "1", selected = true)
        val item = TimelineItem("first", "Alice", "本文", "12:00", reactions = listOf(reaction))
        val action = AndroidUiAction.ActOnEntry(item, EntryOperation.React, emoji)
        messages.react(action)
        messages.react(action.copy(removeReaction = false))
        assertEquals(listOf(
            "DELETE /api/messages/first/reactions?emoji=$emoji",
            """POST /api/messages/first/reactions {"emoji":"$emoji"}""",
        ), requests)
        assertTrue(invalidated.isEmpty())
    }

    @Test fun editingRequiresTheOriginalMessageAndInvalidatesForwardedCardsAfterEachWrite() = withMessages { _, messages ->
        assertFalse(messages.edit("room", "missing", listOf(message), "変更しない"))
        assertTrue(messages.edit("room", "first", listOf(message), "変更後"))
        assertEquals(listOf("first"), invalidated)
        messages.delete("first")
        assertEquals(listOf(
            """PATCH /api/messages/first {"content":"変更後"}""",
            "DELETE /api/messages/first",
        ), requests)
        assertEquals(listOf("first", "first"), invalidated)
    }

    @Test fun anEncryptedEditKeepsMentionsAndCannotFallBackToPlaintext() = withMessages { session, messages ->
        session.rememberEncryptedChannel("room")
        val edits = mutableListOf<Triple<Row, String, EncryptedMentions?>>()
        platform.messageEncryption = object : MessageEncryption {
            override val changes = MutableStateFlow(0L)
            override val recipients = MutableStateFlow(emptyMap<String, RecipientNotice>())
            override val attachmentCipher: AttachmentCipher get() = error("Unexpected attachment")
            override suspend fun decrypt(message: Row) = error("Unexpected decrypt")
            override suspend fun send(channel: String, id: String, parent: String?, body: String,
                mentions: EncryptedMentions, attachments: List<Row>) = error("Unexpected send")
            override suspend fun edit(message: Row, body: String, mentions: EncryptedMentions?) {
                edits += Triple(message, body, mentions)
            }
        }
        assertTrue(messages.edit("room", "first", listOf(message), "@mika 確認"))
        assertEquals(Triple(message, "@mika 確認", EncryptedMentions(listOf("id-mika"))), edits.single())
        platform.messageEncryption = null
        assertFailsWith<IllegalStateException> { messages.edit("room", "first", listOf(message), "秘密") }
        assertTrue(requests.isEmpty())
        assertTrue(invalidated.isEmpty())
    }
}
