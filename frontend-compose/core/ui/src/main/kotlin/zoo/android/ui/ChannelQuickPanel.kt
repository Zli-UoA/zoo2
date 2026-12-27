package zoo.android.ui

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.MutableTransitionState
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.scaleOut
import androidx.compose.ui.graphics.TransformOrigin
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.paneTitle
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Popup
import androidx.compose.ui.window.PopupProperties

enum class ChannelDestination { Settings, Members, AddMember, Notifications }

data class ChannelHeaderDetails(
    val visibility: UiIcon? = null,
    val visibilityLabel: String = "",
    val topic: String = "",
    val memberCount: String? = null,
    val canAddMember: Boolean = false,
    val notificationLevel: String? = null,
    val pin: SettingsEntry.Destination? = null,
    val archived: Boolean = false,
)

@Composable
internal fun ConversationChannelHeader(
    screen: AndroidScreen.Conversation,
    colors: AndroidColors,
    dispatch: (AndroidUiAction) -> Unit,
    back: () -> Unit,
    reveal: MutableTransitionState<Boolean>,
    onDismiss: () -> Unit,
    onToggle: () -> Unit,
    reducedMotion: Boolean,
) {
    val details = screen.channelDetails
    val expanded = reveal.targetState
    val callLabel = androidLabel("call.start", "通話を開始")
    BoxWithConstraints(Modifier.fillMaxWidth()) {
        val density = LocalDensity.current
        var headerHeight by remember { mutableIntStateOf(0) }
        Box(Modifier.onSizeChanged { headerHeight = it.height }) {
            PageHeader(screen.name, colors, details.memberCount ?: screen.description,
                onBack = back, locked = screen.lockedTitle, expanded = expanded,
                onOpen = onToggle, paintBackground = false) {
                if (screen.canCall) UiIconButton(UiIcon.Phone, callLabel, colors.foreground,
                    { dispatch(AndroidUiAction.StartCall) })
            }
        }
        // ウィンドウは閉じ終わるまで維持する。開閉中に窓の高さを変えると本文の上で位置が跳ぶ。
        if (expanded || reveal.currentState || !reveal.isIdle) {
            val width = (maxWidth - SettingsDesign.inset * 2).coerceIn(0.dp, ChannelPanelDesign.maxWidth)
            val height = (maxHeight - with(density) { headerHeight.toDp() } - ChannelPanelDesign.anchorGap * 2)
                .coerceAtLeast(0.dp)
            Popup(
                alignment = Alignment.TopCenter,
                offset = IntOffset(0, headerHeight + with(density) { ChannelPanelDesign.anchorGap.roundToPx() }),
                onDismissRequest = onDismiss,
                properties = PopupProperties(focusable = expanded),
            ) {
                val duration = if (reducedMotion) 0 else ChannelPanelDesign.expansionMillis
                val anchor = TransformOrigin(0.5f, 0f)
                val scale = ChannelPanelDesign.collapsedScale
                AnimatedVisibility(
                    visibleState = reveal,
                    modifier = Modifier.width(width).heightIn(max = height),
                    enter = fadeIn(tween(duration)) + scaleIn(tween(duration), scale, anchor),
                    exit = fadeOut(tween(duration)) + scaleOut(tween(duration), scale, anchor),
                ) {
                    ChannelPanel(screen, details, colors, callLabel) { action ->
                        if (reveal.targetState) {
                            onDismiss()
                            dispatch(action)
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun ChannelPanel(
    screen: AndroidScreen.Conversation,
    details: ChannelHeaderDetails,
    colors: AndroidColors,
    callLabel: String,
    dispatch: (AndroidUiAction) -> Unit,
) {
    val panelTitle = androidLabel("android.channel.quickPanel", "チャンネルメニュー")
    fun open(destination: ChannelDestination) = dispatch(AndroidUiAction.OpenChannelSettings(screen.id, destination))
    Surface(
        Modifier.fillMaxWidth().testTag("channel-quick-panel").semantics { paneTitle = panelTitle },
        shape = SettingsDesign.segmentShape(first = true, last = true),
        color = if (colors.dark) colors.settingsSurface else colors.settingsBackground,
        border = BorderStroke(ChannelPanelDesign.outline, colors.inputBoundary),
        shadowElevation = ChannelPanelDesign.elevation,
    ) {
        Column(Modifier.verticalScroll(rememberScrollState()).padding(vertical = SettingsDesign.actionGap)) {
            Column(Modifier.padding(SettingsDesign.inset),
                verticalArrangement = Arrangement.spacedBy(SettingsDesign.actionGap)) {
                Row(
                    Modifier.fillMaxWidth().semantics(mergeDescendants = true) {
                        heading()
                        if (details.visibilityLabel.isNotBlank()) stateDescription = details.visibilityLabel
                    },
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(SettingsDesign.actionGap),
                ) {
                    details.visibility?.let { UiGlyph(it, colors.secondary) }
                    Text(screen.name, Modifier.weight(1f), color = colors.foreground,
                        fontSize = ChannelPanelDesign.titleSize, fontWeight = AndroidWeights.emphasis,
                        maxLines = 2, overflow = TextOverflow.Ellipsis)
                }
                val summary = details.topic.ifBlank { screen.description }
                if (summary.isNotBlank()) Text(summary, color = colors.secondary,
                    fontSize = ChannelPanelDesign.summarySize, maxLines = 3, overflow = TextOverflow.Ellipsis)
                if (details.archived) Text(androidLabel("moderation.archived", "アーカイブ済み"),
                    color = colors.secondary, fontSize = ChannelPanelDesign.summarySize)
                if (details.canAddMember || screen.canCall) {
                    ChannelPanelActions {
                        if (details.canAddMember) TextAction(androidLabel("members.addLabel", "メンバーを追加"), colors,
                            style = TextActionStyle.Outlined, icon = UiIcon.UserAdd) { open(ChannelDestination.AddMember) }
                        if (screen.canCall) TextAction(callLabel, colors, style = TextActionStyle.Outlined,
                            icon = UiIcon.Phone) { dispatch(AndroidUiAction.StartCall) }
                    }
                }
            }
            PanelRow(androidLabel("members.title", "メンバー"), details.memberCount, UiIcon.Groups, colors) {
                open(ChannelDestination.Members)
            }
            details.notificationLevel?.let { level ->
                PanelRow(androidLabel("notifications.title", "通知"), level, UiIcon.Bell, colors) {
                    open(ChannelDestination.Notifications)
                }
            }
            details.pin?.let { pin ->
                PanelRow(pin.title, null, UiIcon.Pin, colors, destination = false) {
                    dispatch(AndroidUiAction.OpenSetting(pin.id))
                }
            }
            PanelRow(androidLabel("android.channel.settingsAndDetails", "設定と詳細"), null, UiIcon.Settings, colors) {
                open(ChannelDestination.Settings)
            }
        }
    }
}

/** どちらのラベルも一行に収まるときは等幅の二列、それ以外は全幅の一列にする。 */
@Composable
private fun ChannelPanelActions(content: @Composable () -> Unit) {
    Layout(content, Modifier.fillMaxWidth()) { actions, constraints ->
        val width = constraints.maxWidth
        val gap = SettingsDesign.actionGap.roundToPx()
        val half = (width - gap) / 2
        val paired = actions.size == 2 && actions.all { it.maxIntrinsicWidth(Constraints.Infinity) <= half }
        val buttons = actions.map { it.measure(Constraints.fixedWidth(if (paired) half else width)) }
        val height = if (paired) buttons.maxOf { it.height } else buttons.sumOf { it.height } + gap * (buttons.size - 1)
        layout(width, height) {
            var top = 0
            buttons.forEachIndexed { index, button ->
                button.placeRelative(if (paired && index == 1) width - half else 0, top)
                if (!paired) top += button.height + gap
            }
        }
    }
}

@Composable
private fun PanelRow(
    title: String,
    value: String?,
    icon: UiIcon,
    colors: AndroidColors,
    destination: Boolean = true,
    onClick: () -> Unit,
) {
    LabeledRow(title, value, colors, Modifier.fillMaxWidth()
        .heightIn(min = AndroidControlSize.target).clickable(role = Role.Button, onClick = onClick),
        leading = { UiGlyph(icon, colors.secondary) }) {
        if (destination) UiGlyph(UiIcon.Next, colors.secondary, iconSize = AndroidControlSize.inlineIcon)
    }
}
