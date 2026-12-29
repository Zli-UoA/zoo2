package zoo.android

import zoo.android.ui.ChannelItem
import zoo.android.ui.ChannelSection
import zoo.android.ui.SelfDmPendingId
import zoo.android.ui.ThemeTopic
import zoo.android.ui.withFolders

class StartupIndex(rows: List<ChannelSection>, val topics: List<ThemeTopic> = emptyList()) {
    val connectedSections = rows.withFolders(topics)
    // 「自分（メモ）」の作成行は接続直後の一覧から使う。復元中に開ける宛先は保存済みのものだけ。
    val sections = connectedSections.map { section ->
        if (section.channels.firstOrNull()?.id == SelfDmPendingId) section.copy(channels = section.channels.drop(1))
        else section
    }
    val channels: Map<String, ChannelItem> = sections.flatMap { it.channels }.associateBy { it.id }
}
