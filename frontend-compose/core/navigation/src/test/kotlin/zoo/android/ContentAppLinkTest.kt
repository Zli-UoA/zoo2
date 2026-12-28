package zoo.android

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import zoo.ChannelLinkTarget
import zoo.obj

class ContentAppLinkTest {
    private val server = "https://zoo.example:8443"
    private val parent = "019503a2-2290-701b-bf20-1a3338885566"

    @Test
    fun startupLinkRequiresTheSavedAccountsMembership() {
        val account = ShareAccount(server, "me")
        val channel = obj("id" to "private", "is_private" to true)
        val membership = obj("channel_id" to "private", "user_id" to "me")
        val saved = CachedChannelList(listOf(channel), emptyMap(), listOf(membership))
        val url = "$server/channels/private?thread=$parent"
        assertEquals(ChannelLinkTarget("private", threadId = parent), cachedChannelLink(url, account, saved))
        assertNull(cachedChannelLink(url, account.copy(userId = "different"), saved))
        assertNull(cachedChannelLink(url, account.copy(server = "https://other.example"), saved))
        assertNull(cachedChannelLink(url, account, saved.copy(channels = listOf(obj("id" to "private", "archive_at" to "01")))))
    }

    @Test
    fun acceptsWorkspaceLinksAndKeepsFederatedPostIdsIntact() {
        assertEquals(ContentAppLink.Channel(ChannelLinkTarget("general")),
            parseContentAppLink("$server/channels/general?utm_source=x&utm_source=y", server))
        assertEquals(ContentAppLink.Channel(ChannelLinkTarget("general", threadId = parent)),
            parseContentAppLink("$server/channels/general?thread=$parent", server))
        val post = "$server/home/posts/https%3A%2F%2Fremote.example%2Fnotes%2F42"
        assertEquals(ContentAppLink.Post("https://remote.example/notes/42", post), parseContentAppLink(post, server))
    }

    @Test
    fun rejectsMalformedAndAmbiguousDestinations() {
        for (url in listOf(
            "https://other.example/channels/%2e%2e",
            "$server/channels/general?%6Dessage=../x",
            "https://other@zoo.example:8443/channels/general",
            "http://zoo.example:8443/channels/general",
            "$server/channels/%2e%2e", "$server/home/posts/..%2Fsecret",
            "$server/channels/general/extra", "$server/channels/general?message=../x",
            "$server/channels/general?thread=$parent&thread=$parent",
            "$server/android/reauth-callback", "$server/zap/42",
        )) assertNull(parseContentAppLink(url, server), url)
    }
}
