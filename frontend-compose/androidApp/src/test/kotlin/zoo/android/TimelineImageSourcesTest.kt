package zoo.android

import kotlinx.serialization.json.JsonArray
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import zoo.android.ui.TimelineMedia
import zoo.android.ui.TimelineMediaKind
import zoo.android.ui.translatedTimelineMediaName
import zoo.obj

class TimelineImageSourcesTest {
    private val base = "https://zoo.example"
    private val imageId = "a".repeat(64)
    private val name: (TimelineMediaKind) -> String = { kind -> translatedTimelineMediaName(kind) { it } }

    @Test
    fun remotePostReactionUsesItsOwnRegisteredImage() {
        val code = ":cat@other.example:"
        val emoji = obj("name" to code, "url" to "https://cdn.example/cat.png", "image_id" to imageId)
        val post = obj(
            "id" to "https://peer.example/notes/abc", "visibility" to "public", "remote" to true,
            "reactions" to JsonArray(listOf(obj("reaction" to code, "emoji" to emoji, "count" to 2))),
        )
        val mapper = TimelineEntryMapper(base, "me", { "" }, { "" }, mediaName = name)
        val badge = mapper.entry(post, emptyMap()).reactions.single()
        assertEquals(code, badge.label)
        assertEquals("$base/api/activitypub/emoji-images/$imageId", badge.image)
    }

    @Test fun retainsRemovalOfSelectedPostReactionsButDisablesUnsupportedReactions() {
        assertFalse(timelineReactionCanToggle(":star:", selected = false, canReact = false, post = true))
        assertTrue(timelineReactionCanToggle(":star:", selected = true, canReact = false, post = true))
        assertFalse(timelineReactionCanToggle("apub:$imageId::star:", selected = false, canReact = true, post = false))
    }

    @Test
    fun avatarAndEmojiResolveAgainstTheApiAndRemoteImagesUseTheRegisteredProxy() {
        val descriptor = obj("image_id" to imageId, "url" to "https://remote.example/emoji.png")
        val proxy = "$base/api/activitypub/emoji-images/$imageId"
        assertEquals(proxy, timelineAvatarUrl(base, obj("avatar" to descriptor)))
        assertEquals(proxy, timelineEmojiUrl(base, descriptor))
        assertEquals(":party:" to proxy, timelineReactionEmoji(base, "apub:$imageId::party:", emptyMap()))
        assertEquals("$base/api/emoji-images/party", timelineAvatarUrl(base, obj("avatar_url" to "/api/emoji-images/party")))
        assertNull(timelineImageUrl(base, "//remote.example/emoji.png"))
    }

    @Test
    fun ignoresMissingEmojiBeyondTheImageLimit() {
        val known = (1..32).associate { index -> ":emoji$index:" to "$base/emoji/$index" }
        val body = known.keys.joinToString(" ") + " :unknown:"
        val resolved = timelineBodyEmojis(base, obj(), obj(), body, false, known)
        assertFalse(hasMissingWorkspaceEmoji(body, resolved))
        assertTrue(hasMissingWorkspaceEmoji(":unknown: $body", resolved))
    }

    @Test
    fun unregisteredPostImageCanUseBlurhashWithoutLoadingTheRemoteUrl() {
        val hash = "LEHV6nWB2yk8pyo0adR*.7kCMdnj"
        val media = checkNotNull(timelinePostMedia(base, obj(
            "url" to "https://remote.example/unregistered.png", "media_type" to "image/png",
            "blurhash" to hash, "is_sensitive" to true,
        ), name))
        assertEquals(hash, media.blurhash)
        assertTrue(media.sensitive)
        assertNull(media.url)
        assertNull(media.previewUrl)
    }

    @Test
    fun sameImageAtTwoRemoteUrlsUsesOneTileAndKeepsTheSensitiveFlag() {
        val first = TimelineMedia("original", "photo", TimelineMediaKind.Image,
            url = "https://remote.example/raw.jpg", previewUrl = "$base/api/activitypub/media-images/$imageId")
        val same = first.copy(key = "alternate", url = "https://remote.example/alternate.jpg", sensitive = true)
        val shown = distinctTimelineMedia(listOf(first, same)).single()
        assertEquals(first.url, shown.url)
        assertTrue(shown.sensitive)
    }
    @Test
    fun bridgeMergesPreviouslyDistinctGroupsAndKeepsSourceUrls() {
        val first = TimelineMedia("first", "photo", TimelineMediaKind.Image, url = "$base/one")
        val second = first.copy(key = "second", url = "$base/two", sensitive = true)
        val bridge = first.copy(url = second.url, previewUrl = "$base/proxy")
        val shown = distinctTimelineMedia(listOf(first, second, bridge, second)).single()
        assertEquals(first.key, shown.key)
        assertTrue(shown.sensitive)
        assertEquals(setOf("$base/one", "$base/two", "$base/proxy"), timelineImageIdentities(listOf(first, second, bridge)))
    }
}
