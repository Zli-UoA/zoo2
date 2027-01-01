package zoo.android.ui

import android.view.WindowManager
import androidx.compose.animation.core.MutableTransitionState
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.rememberTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.State
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.drawscope.clipRect
import androidx.compose.ui.input.pointer.pointerInput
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

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ConversationChannelHeader(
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
    val duration = if (reducedMotion) 0 else ChannelPanelDesign.expansionMillis
    val transition = rememberTransition(reveal, label = "Channel menu")
    val progress = transition.animateFloat(transitionSpec = { tween(duration) }, label = "Menu reveal") {
        if (it) 1f else 0f
    }
    val callLabel = androidLabel("call.start", "通話を開始")
    BoxWithConstraints(Modifier.fillMaxWidth()) {
        var headerHeight by remember { mutableIntStateOf(0) }
        val toggleLabel = if (expanded) androidLabel("android.channel.closeQuickPanel", "チャンネルメニューを閉じる")
            else androidLabel("android.channel.openQuickPanel", "チャンネルメニューを開く")
        TopAppBar(
            modifier = Modifier.onSizeChanged { headerHeight = it.height },
            navigationIcon = {
                MaterialIconAction(UiIcon.Back, androidLabel("home.back", "戻る"), colors.foreground, back)
            },
            title = {
                PageHeaderTitle(screen.name, details.memberCount ?: screen.description, colors.foreground, colors.secondary,
                    locked = screen.lockedTitle, onOpen = onToggle, openLabel = toggleLabel, menuProgress = progress,
                    modifier = Modifier.fillMaxWidth())
            },
            actions = {
                if (screen.canCall) MaterialIconAction(UiIcon.Phone, callLabel, colors.foreground,
                    { dispatch(AndroidUiAction.StartCall) })
                OmikujiHeaderAction(colors)
            },
            windowInsets = WindowInsets(0, 0, 0, 0),
            expandedHeight = maxOf(PageHeaderDesign.minHeight, with(LocalDensity.current) { (PageHeaderDesign.title * 2.4f).toDp() }),
            colors = TopAppBarDefaults.topAppBarColors(containerColor = Color.Transparent),
        )
        // 同じ窓をヘッダーの上端に固定する。閉じる途中で再度タップしても表示範囲だけを反転する。
        if (expanded || reveal.currentState || !reveal.isIdle) {
            val width = (maxWidth - SettingsDesign.inset * 2).coerceIn(0.dp, ChannelPanelDesign.maxWidth)
            val height = maxHeight
            Popup(
                alignment = Alignment.TopCenter,
                onDismissRequest = onDismiss,
                // メニューは戻るキーを受け取るが、編集中の IME の接続先は本文のままにする。
                properties = PopupProperties(flags = WindowManager.LayoutParams.FLAG_WATCH_OUTSIDE_TOUCH or
                    WindowManager.LayoutParams.FLAG_ALT_FOCUSABLE_IM, excludeFromSystemGesture = false),
            ) {
                // 窓の外側で ACTION_DOWN を受けると、端からの戻るジェスチャーを取り消す前に閉じてしまう。
                // 会話の範囲でタップが成立したときだけ閉じ、システムの戻る操作には端を譲る。
                Box(Modifier.size(maxWidth, height), contentAlignment = Alignment.TopCenter) {
                    Box(Modifier.matchParentSize().pointerInput(onDismiss) {
                        detectTapGestures { onDismiss() }
                    })
                    Box(Modifier.width(width).heightIn(max = height).drawWithContent {
                        val start = headerHeight.toFloat().coerceAtMost(size.height)
                        val edge = start + (size.height - start) * progress.value
                        clipRect(bottom = edge) { this@drawWithContent.drawContent() }
                    }) {
                        ChannelPanel(screen, details, colors, callLabel, progress, onToggle) { action ->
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
}

@Composable
internal fun ChannelMenuArrow(progress: State<Float>, color: Color) {
    Box(Modifier.graphicsLayer { rotationZ = 180f * progress.value }) {
        UiGlyph(UiIcon.ExpandMore, color, AndroidControlSize.inlineIcon)
    }
}

@Composable
private fun ChannelPanel(
    screen: AndroidScreen.Conversation,
    details: ChannelHeaderDetails,
    colors: AndroidColors,
    callLabel: String,
    progress: State<Float>,
    onToggle: () -> Unit,
    dispatch: (AndroidUiAction) -> Unit,
) {
    val panelTitle = androidLabel("android.channel.quickPanel", "チャンネルメニュー")
    fun open(destination: ChannelDestination) = dispatch(AndroidUiAction.OpenChannelSettings(screen.id, destination))
    Surface(
        Modifier.fillMaxWidth().testTag("channel-quick-panel").semantics { paneTitle = panelTitle },
        shape = SettingsDesign.segmentShape(first = true, last = true),
        color = if (colors.dark) colors.settingsSurface else colors.settingsBackground,
        contentColor = colors.foreground,
        border = BorderStroke(ChannelPanelDesign.outline, colors.inputBoundary),
    ) {
        Column(Modifier.verticalScroll(rememberScrollState()).padding(vertical = SettingsDesign.actionGap)) {
            Column(Modifier.padding(horizontal = SettingsDesign.inset).padding(bottom = SettingsDesign.inset),
                verticalArrangement = Arrangement.spacedBy(SettingsDesign.actionGap)) {
                Row(
                    Modifier.fillMaxWidth().heightIn(min = AndroidControlSize.target).clip(MaterialTheme.shapes.medium)
                        .clickable(role = Role.Button, onClickLabel = androidLabel("android.channel.closeQuickPanel", "チャンネルメニューを閉じる"), onClick = onToggle)
                        .semantics(mergeDescendants = true) {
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
                    ChannelMenuArrow(progress, colors.secondary)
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
