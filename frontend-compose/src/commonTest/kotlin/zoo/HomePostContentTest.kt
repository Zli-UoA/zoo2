package zoo

import kotlin.test.*

class HomePostContentTest {
    @Test fun onlyFederatedPublicOrUnlistedOriginalsWithSupportedIdsCanBeQuoted() {
        fun eligible(visibility: String, apub: Boolean = true, remote: String? = null) =
            canQuoteHomePost(obj("id" to (remote ?: "local-id"), "remote" to (remote != null),
                "apub" to apub, "visibility" to visibility))

        assertTrue(eligible("public"))
        assertTrue(eligible("unlisted", remote = "https://remote.test/notes/1"))
        assertFalse(eligible("public", apub = false))
        for (scope in listOf("followers", "direct", "local")) assertFalse(eligible(scope))
        for (id in listOf("http://remote.test/1", "https://remote.test:8443/1", "https://user@remote.test/1")) {
            assertFalse(eligible("public", remote = id))
        }
    }

    @Test fun federationFallbackIsRemovedOnceWithoutTrimmingTheAuthorsOwnLink() {
        val uri = "https://remote.test/notes/one"
        val comment = "参照 <$uri>"
        assertEquals(comment, homeQuoteComment("$comment\n\nRE: <$uri>", uri))
        assertEquals(comment, homeQuoteComment(comment, uri))
        assertEquals("", homeQuoteComment("<$uri>", uri))
    }

    @Test fun quoteUrlsAreExcludedBeforeTheThreePreviewLimit() {
        val body = "https://quoted.test https://a.test https://b.test https://c.test"
        val quote = "https://quoted.test/"
        assertEquals(listOf("https://a.test/", "https://b.test/", "https://c.test/"), previewUrls(body, quote))
        assertEquals("https://a.test/", messageLinks(body, "https://zoo.test", excludeUrl = quote).external)
    }
}
