package zoo.android.ui

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

class TweetEmbedTest {
    @Test
    fun recognizesOnlyIndividualTwitterAndXPosts() {
        assertEquals("2116553910358049058", tweetId("https://twitter.com/ZliOfficial/status/2116553910358049058"))

        for (url in listOf(
            "https://x.com/name/status/123?s=20",
            "https://twitter.com/name/status/123/",
            "https://mobile.twitter.com/i/web/status/123",
            "https://x.com/i/status/123",
        )) {
            assertEquals("123", tweetId(url), url)
        }

        for (url in listOf(
            "https://x.com/name",
            "https://x.com/name/status/abc",
            "https://x.com/name/status/123/photo/1",
            "https://x.com.example.org/name/status/123",
            "https://x.com:8443/name/status/123",
            "https://example.org/?url=https://x.com/name/status/123",
        )) {
            assertNull(tweetId(url), url)
        }
    }
}
