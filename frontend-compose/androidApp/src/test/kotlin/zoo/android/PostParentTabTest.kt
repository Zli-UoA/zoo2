package zoo.android

import kotlin.test.Test
import kotlin.test.assertEquals
import zoo.android.ui.TopPage

class PostParentTabTest {
    /** 投稿の詳細は、開いた元の画面のタブをレールで選択中にする（会話の投稿リンクからならチャンネル）。 */
    @Test fun postDetailKeepsTheTabItWasOpenedFrom() {
        assertEquals(TopPage.Channels, postParentTab("/channels/dev", searching = false, inChannel = true))
        assertEquals(TopPage.Home, postParentTab("/home", searching = false, inChannel = false))
        assertEquals(TopPage.Search, postParentTab("/search", searching = true, inChannel = false))
        assertEquals(TopPage.Notifications, postParentTab("/notifications", searching = false, inChannel = false))
        assertEquals(TopPage.Bubble, postParentTab("/bubble", searching = false, inChannel = false))
        assertEquals(TopPage.Settings, postParentTab("/settings", searching = false, inChannel = false))
        assertEquals(TopPage.Channels, postParentTab("/", searching = false, inChannel = false))
    }
}
