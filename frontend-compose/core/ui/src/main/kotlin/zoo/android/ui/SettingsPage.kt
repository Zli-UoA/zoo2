package zoo.android.ui

import androidx.compose.foundation.ScrollState
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.LargeTopAppBar
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.material3.rememberTopAppBarState
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.input.nestedscroll.nestedScroll
import androidx.compose.ui.layout.boundsInRoot
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.sp

data class SettingsGroup(val title: String, val entries: List<SettingsEntry>, val description: String? = null)

@Immutable
sealed interface SettingsEntry {
    val id: String
    val title: String

    data class Action(override val id: String, override val title: String, val icon: UiIcon) : SettingsEntry
    /** 行全体で確認ダイアログを開く。確定はダイアログ内で行う。 */
    data class Confirmation(
        override val id: String,
        override val title: String,
        val icon: UiIcon = UiIcon.Close,
        val destructive: Boolean = true,
    ) : SettingsEntry
    data class Destination(
        override val id: String,
        override val title: String,
        val value: String? = null,
        val categoryIcon: UiIcon? = null,
        val wrapValue: Boolean = false,
    ) : SettingsEntry
    data class Choice(override val id: String, override val title: String, val selected: Boolean, val description: String? = null) : SettingsEntry
    data class Information(override val id: String, override val title: String, val detail: String? = null) : SettingsEntry
    data class Toggle(override val id: String, override val title: String, val enabled: Boolean, val description: String? = null) : SettingsEntry
}

@Composable
fun SettingsPage(
    groups: List<SettingsGroup>,
    colors: AndroidColors,
    open: (String) -> Unit,
    toggle: (String, Boolean) -> Unit,
    title: String = androidLabel("settings.navTitle", "設定"),
    onBack: (() -> Unit)? = null,
    scopeNote: String? = null,
    sessionActions: (@Composable (ScrollState, Rect?) -> Unit)? = null,
) {
    SettingsFrame(title, colors, onBack) {
        val scroll = rememberScrollState()
        var viewport by remember { mutableStateOf<Rect?>(null) }
        Column(
            Modifier.fillMaxSize()
                .then(if (sessionActions == null) Modifier else Modifier.onGloballyPositioned { viewport = it.boundsInRoot() })
                .verticalScroll(scroll)
                .padding(SettingsDesign.inset),
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            Column(Modifier.widthIn(max = SettingsDesign.maxWidth).fillMaxWidth()) {
                scopeNote?.let {
                    Text(it, Modifier.padding(start = SettingsDesign.inset, end = SettingsDesign.inset, bottom = SettingsDesign.labelGap),
                        color = colors.secondary, fontSize = 13.sp)
                }
                Column(verticalArrangement = Arrangement.spacedBy(SettingsDesign.sectionGap)) {
                    for (group in groups) key(group.title) { SettingsGroupColumn(group, colors, open, toggle) }
                    sessionActions?.invoke(scroll, viewport)
                }
            }
        }
    }
}

/** The app shell owns the system insets and navigation. Only settings content drives this bar. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SettingsFrame(
    title: String,
    colors: AndroidColors,
    onBack: (() -> Unit)?,
    actions: @Composable RowScope.() -> Unit = {},
    content: @Composable ColumnScope.() -> Unit,
) {
    val scroll = TopAppBarDefaults.exitUntilCollapsedScrollBehavior(rememberTopAppBarState())
    val scheme = MaterialTheme.colorScheme
    MaterialTheme(colorScheme = scheme.copy(surfaceVariant = colors.settingsIconSurface)) {
        Column(Modifier.fillMaxSize().background(colors.settingsBackground).nestedScroll(scroll.nestedScrollConnection)) {
            LargeTopAppBar(
                title = {
                    Text(title, Modifier.semantics { heading() }, fontWeight = AndroidWeights.emphasis,
                        maxLines = 2, overflow = TextOverflow.Ellipsis)
                },
                navigationIcon = {
                    if (onBack != null) {
                        UiIconButton(UiIcon.Back, androidLabel("home.back", "戻る"), colors.foreground, onBack)
                    }
                },
                actions = actions,
                windowInsets = WindowInsets(0, 0, 0, 0),
                colors = TopAppBarDefaults.topAppBarColors(
                    containerColor = colors.settingsBackground,
                    scrolledContainerColor = colors.settingsBackground,
                    titleContentColor = colors.foreground,
                ),
                scrollBehavior = scroll,
            )
            content()
        }
    }
}

@Composable
internal fun SettingsSegments(
    size: Int,
    surface: Color,
    itemKey: (Int) -> Any,
    modifier: Modifier = Modifier,
    content: @Composable (Int, Modifier) -> Unit,
) {
    Column(
        modifier,
        verticalArrangement = Arrangement.spacedBy(SettingsDesign.segmentGap),
    ) {
        repeat(size) { index ->
            key(itemKey(index)) {
                content(index, Modifier.settingsSegment(surface, first = index == 0, last = index == size - 1))
            }
        }
    }
}

fun Modifier.settingsSegment(colors: AndroidColors, first: Boolean = true, last: Boolean = true): Modifier =
    settingsSegment(colors.settingsSurface, first, last)

private fun Modifier.settingsSegment(surface: Color, first: Boolean, last: Boolean): Modifier =
    clip(SettingsDesign.segmentShape(first, last)).background(surface)

/** 設定の 1 まとまり（見出しと項目）。設定画面と、通話中の音声処理のシートで共用する。 */
@Composable
internal fun SettingsGroupColumn(
    group: SettingsGroup,
    colors: AndroidColors,
    open: (String) -> Unit,
    toggle: (String, Boolean) -> Unit,
    surface: Color = colors.settingsSurface,
    descriptionBelowEntries: Boolean = false,
) {
    val choices = group.entries.any { it is SettingsEntry.Choice }
    val description: @Composable () -> Unit = {
        group.description?.let {
            val spacing = if (descriptionBelowEntries) Modifier.padding(top = SettingsDesign.labelGap)
                else Modifier.padding(bottom = SettingsDesign.gap)
            Text(it, Modifier.padding(horizontal = SettingsDesign.inset).then(spacing),
                color = colors.secondary, fontSize = 13.sp)
        }
    }
    Column(if (choices) Modifier.selectableGroup() else Modifier) {
        if (group.title.isNotBlank()) Text(
            group.title,
            Modifier.padding(start = SettingsDesign.inset, end = SettingsDesign.inset, bottom = SettingsDesign.labelGap)
                .semantics { heading() },
            color = colors.secondary,
            fontSize = 13.sp,
            fontWeight = AndroidWeights.label,
        )
        if (!descriptionBelowEntries) description()
        SettingsSegments(group.entries.size, surface, itemKey = { group.entries[it].id }) { index, segment ->
            SettingsRow(group.entries[index], colors, segment, open, toggle)
        }
        if (descriptionBelowEntries) description()
    }
}

@Composable
private fun SettingsRow(
    entry: SettingsEntry,
    colors: AndroidColors,
    segment: Modifier,
    open: (String) -> Unit,
    toggle: (String, Boolean) -> Unit,
) {
    if (entry is SettingsEntry.Action) {
        var confirming by rememberSaveable { mutableStateOf(false) }
        SettingsActionRow(entry.title, entry.icon, colors, segment, destructive = true) { confirming = true }
        if (confirming && LocalPageInteractive.current) {
            ZooDialog(
                colors,
                onDismissRequest = { confirming = false },
                title = { Text(entry.title) },
                destructive = true,
                dismissButton = { DialogAction(androidLabel("common.cancel", "キャンセル"), UiIcon.Close) { confirming = false } },
                confirmButton = {
                    DialogAction(entry.title, entry.icon) {
                        confirming = false
                        open(entry.id)
                    }
                },
            )
        }
        return
    }
    val action = when (entry) {
        is SettingsEntry.Action, is SettingsEntry.Information -> Modifier
        is SettingsEntry.Choice -> Modifier.selectable(entry.selected, role = Role.RadioButton) { open(entry.id) }
        is SettingsEntry.Confirmation, is SettingsEntry.Destination -> Modifier.clickable(role = Role.Button) { open(entry.id) }
        is SettingsEntry.Toggle -> Modifier.toggleable(entry.enabled, role = Role.Switch) { toggle(entry.id, it) }
    }
    val detail = when (entry) {
        is SettingsEntry.Choice -> entry.description
        is SettingsEntry.Destination -> entry.value
        is SettingsEntry.Toggle -> entry.description
        is SettingsEntry.Information -> entry.detail
        else -> null
    }
    val icon = when (entry) {
        is SettingsEntry.Confirmation -> entry.icon
        is SettingsEntry.Destination -> entry.categoryIcon
        else -> null
    }
    val ink = if (entry is SettingsEntry.Confirmation && entry.destructive) colors.destructive else colors.foreground
    val rowHeight = if (icon == null) SettingsDesign.rowHeight else SettingsDesign.categoryHeight
    Column(Modifier.fillMaxWidth().then(segment)) {
        LabeledRow(entry.title, detail, colors, action.heightIn(min = rowHeight),
            titleWeight = AndroidWeights.label, titleColor = ink,
            leading = icon?.let { glyph ->
                {
                    Box(Modifier.size(SettingsDesign.iconBadge).background(colors.settingsIconSurface, CircleShape),
                        contentAlignment = Alignment.Center) { UiGlyph(glyph, ink) }
                }
            },
            detailMaxLines = if (icon == null || (entry is SettingsEntry.Destination && entry.wrapValue)) Int.MAX_VALUE else 1,
        ) {
            when (entry) {
                is SettingsEntry.Information, is SettingsEntry.Action, is SettingsEntry.Confirmation -> Unit
                is SettingsEntry.Choice -> if (entry.selected) UiGlyph(UiIcon.Check, colors.foreground, iconSize = AndroidControlSize.inlineIcon)
                is SettingsEntry.Destination -> UiGlyph(UiIcon.Next, colors.secondary, iconSize = AndroidControlSize.inlineIcon)
                is SettingsEntry.Toggle -> SettingsSwitch(checked = entry.enabled, onCheckedChange = null)
            }
        }
        if (entry is SettingsEntry.Toggle && entry.id == "swipe" && entry.enabled) {
            var tried by rememberSaveable { mutableStateOf(false) }
            Row(Modifier.fillMaxWidth().then(swipeReplyGesture { tried = true })
                .heightIn(min = AndroidControlSize.target).padding(horizontal = SettingsDesign.inset, vertical = SettingsDesign.actionGap),
                verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(SettingsDesign.actionGap)) {
                UiGlyph(UiIcon.Bubble, colors.secondary, AndroidControlSize.inlineIcon)
                Text(if (tried) androidLabel("android.settings.swipeRecognized", "返信ジェスチャーを認識しました") else androidLabel("android.settings.swipeTry", "ここを左にスワイプして試す"),
                    color = colors.secondary, fontSize = 14.sp)
            }
        }
    }
}

@Composable
fun SettingsActionRow(
    title: String,
    icon: UiIcon,
    colors: AndroidColors,
    segment: Modifier = Modifier.settingsSegment(colors),
    detail: String? = null,
    enabled: Boolean = true,
    destructive: Boolean = false,
    onClick: () -> Unit,
) {
    val subdued = if (enabled) colors.secondary else colors.foreground.copy(alpha = SettingsDesign.disabledContentAlpha)
    val ink = when {
        !enabled -> subdued
        destructive -> colors.destructive
        else -> colors.foreground
    }
    LabeledRow(title, detail, colors,
        segment.clickable(enabled = enabled, role = Role.Button, onClick = onClick).heightIn(min = SettingsDesign.rowHeight),
        titleWeight = AndroidWeights.label, titleColor = ink, detailColor = subdued) {
        UiGlyph(icon, if (destructive) ink else subdued)
    }
}
