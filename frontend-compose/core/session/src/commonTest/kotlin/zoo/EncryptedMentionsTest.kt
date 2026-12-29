package zoo

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/** `client-types` の `mentions::encrypted_mentions`、React の `encryptedMentions` と同じ例。 */
class EncryptedMentionsTest {
    private val users = listOf("u1" to "alice", "u2" to "bob.k", "u3" to "carol")

    @Test
    fun decorationPreservesWarmRecipients() {
        assertEquals(
            encryptedMentions("@@alice", users),
            encryptedMentions("[資料](https://example.org/a(b))~~@@alice~~ https://example.org/(b[c])~~@@carol~~", users),
        )
        assertEquals(
            encryptedMentions("@@carol", users),
            encryptedMentions("https://example.org/~~@@alice HTTP://a.co/(@@bob.k) ~~@@carol~~", users),
        )
        assertEquals(listOf("dot"), encryptedMentions("@@.", listOf("dot" to ".")).warmUserIds)
        assertEquals(
            encryptedMentions("@@alice @@bob.k @@carol", users),
            encryptedMentions("**@@alice** ~~@@bob.k~~ <b>@@carol</b> **@@here**", users),
        )
    }

    @Test
    fun warmRecipientsExcludeOrdinaryMentionsInEitherOrderAndBroadcasts() {
        val mentions = encryptedMentions("@@alice @@bob.k @carol @bob.k @@carol", users)
        assertEquals(listOf("u1", "u2", "u3"), mentions.userIds)
        assertEquals(listOf("u1"), mentions.warmUserIds)
        assertTrue(encryptedMentions("@channel @@alice", users).warmUserIds.isEmpty())
    }

    @Test
    fun findsUsersChannelAndHereLikeTheServer() {
        val mentions = encryptedMentions("@alice と @bob.k. @Channel (@here) @nobody", users)
        assertEquals(listOf("u1", "u2"), mentions.userIds)
        assertTrue(mentions.channel)
        assertTrue(mentions.here)
    }

    @Test
    fun ignoresMailAddressesAndUnknownNames() {
        assertEquals(EncryptedMentions(), encryptedMentions("mail carol@example.com, @dave @@alice１ @@here @@channel @@alice@host @@@bob.k", users))
    }

    @Test
    fun deduplicatesAndSorts() {
        assertEquals(listOf("u1", "u3"), encryptedMentions("@carol @alice、@carol！", users).userIds)
    }
}
