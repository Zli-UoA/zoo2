package zoo.android

import zoo.android.ui.ChannelItem
import zoo.android.ui.ChannelSection
import zoo.android.ui.SelfDmPendingId

class StartupIndex(val connectedSections: List<ChannelSection>) {
    // 「自分（メモ）」の作成行は接続直後の一覧から使う。復元中に開ける宛先は保存済みのものだけ。
    val sections = connectedSections.map { section ->
        if (section.channels.firstOrNull()?.id == SelfDmPendingId) section.copy(channels = section.channels.drop(1))
        else section
    }
    val channels: Map<String, ChannelItem> = sections.flatMap { it.channels }.associateBy { it.id }
}
