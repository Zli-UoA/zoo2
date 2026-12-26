package zoo.android.ui

import androidx.compose.ui.text.LinkAnnotation
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class ChannelLinkTextTest {
    private val app = "https://zoo.test/channels/c?message=m"
    private val labelled: (String, Boolean) -> EntryChannelLink? = { url, _ ->
        if (url.startsWith("https://zoo.test/")) EntryChannelLink("はるさん: #開発", messageIcon = true) {} else null
    }

    @Test
    fun onlyBareLinksToThisAppAreShortened() {
        val blue = AndroidColors(false).link
        val text = formatEntry("見て $app と [資料]($app) と https://example.test/a", linkColor = blue, channelLink = labelled)
        // アイコンの位置は、読みのない文字にする。
        assertEquals("見て \uFFFC はるさん: #開発 と 資料 と https://example.test/a", text.text)
        val links = text.getLinkAnnotations(0, text.length).map { it.item }
        assertEquals(2, links.count { it is LinkAnnotation.Clickable })
        assertEquals("https://example.test/a", links.filterIsInstance<LinkAnnotation.Url>().single().url)
        val styles = links.map { it.styles?.style }
        assertTrue(styles.all { it?.color == blue })
        assertTrue(styles.all { it?.textDecoration == androidx.compose.ui.text.style.TextDecoration.None })
    }
}
