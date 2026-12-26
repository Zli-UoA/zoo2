package zoo.android.ui

import androidx.compose.runtime.Composable
import androidx.compose.runtime.key
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics

@Composable
internal fun NavigationTabSettings(colors: AndroidColors, save: (NavigationTabs) -> Unit) {
    val tabs = LocalNavigationTabs.current
    val home = LocalHomeVisible.current
    val pages = tabs.editable(home)
    SettingsSegments(pages.size + 1, colors) { index, segment ->
        if (index == pages.size) {
            LabeledRow(androidLabel(TopPage.Settings.translationKey, TopPage.Settings.title),
                androidLabel("androidTabs.fixed", "常に末尾に表示"), colors,
                segment, titleWeight = AndroidWeights.label)
        } else {
            val page = pages[index]
            key(page) {
                val label = androidLabel(page.translationKey, page.title)
                LabeledRow(label, null, colors, segment, titleWeight = AndroidWeights.label) {
                    UiIconButton(UiIcon.ExpandMore, androidLabel("androidTabs.up", "$label を上へ移動", "title" to label),
                        if (index > 0) colors.foreground else Color.Transparent,
                        { save(tabs.move(page, -1, home)) }, enabled = index > 0,
                        modifier = Modifier.rotate(180f))
                    UiIconButton(UiIcon.ExpandMore, androidLabel("androidTabs.down", "$label を下へ移動", "title" to label),
                        if (index < pages.lastIndex) colors.foreground else Color.Transparent,
                        { save(tabs.move(page, 1, home)) }, enabled = index < pages.lastIndex)
                    SettingsSwitch(page !in tabs.hidden, { save(tabs.toggle(page, home)) },
                        Modifier.semantics { contentDescription = label })
                }
            }
        }
    }
    val visible = tabs.visible(home)
    SettingsGroupColumn(
        SettingsGroup(androidLabel("androidTabs.start", "起動時に開くタブ"), visible.map { page ->
            SettingsEntry.Choice(page.name, androidLabel(page.translationKey, page.title), page == tabs.initial(home))
        }),
        colors,
        open = { name -> save(tabs.copy(start = visible.first { it.name == name })) },
        toggle = { _, _ -> },
    )
}
