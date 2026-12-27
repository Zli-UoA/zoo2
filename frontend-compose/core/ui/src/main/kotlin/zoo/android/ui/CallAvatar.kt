package zoo.android.ui

import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.indication
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.material3.ripple
import androidx.compose.material3.Text
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.compose.ui.window.DialogWindowProvider
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import android.app.Activity
import android.content.Context
import android.content.ContextWrapper
import android.content.pm.ActivityInfo
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.layout.MeasureScope
import androidx.compose.ui.layout.MeasureResult
import androidx.compose.ui.layout.Measurable
import androidx.compose.ui.layout.IntrinsicMeasurable
import androidx.compose.ui.layout.IntrinsicMeasureScope
import androidx.compose.ui.layout.MeasurePolicy
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.coerceAtLeast
import androidx.compose.ui.unit.coerceAtMost
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import kotlin.math.roundToLong
import kotlin.math.sqrt
import kotlin.time.TimeMark
import kotlinx.coroutines.delay
import zoo.phone.CallPeerStats

@Composable
internal fun CallAvatar(
    call: AndroidScreen.Call,
    colors: AndroidColors,
    motion: Boolean,
    remoteAudioLevel: () -> Float,
) {
    Box(Modifier.size(CallDesign.avatarFrame), contentAlignment = Alignment.Center) {
        if (call.incoming && motion) {
            val ring = rememberInfiniteTransition(label = "Incoming call")
            val phase = ring.animateFloat(0f, 1f, infiniteRepeatable(tween(2_400, easing = LinearEasing)),
                label = "Ring phase")
            Canvas(Modifier.matchParentSize()) {
                val radius = 45.dp.toPx()
                val cycle = (phase.value + .26f) % 1f
                repeat(2) { index ->
                    val progress = (cycle - index * .16f) / .48f
                    if (progress in 0f..1f) {
                        drawCircle(colors.accent.copy(alpha = .55f * (1f - progress)),
                            radius + 29.dp.toPx() * progress, style = Stroke(1.5.dp.toPx()))
                    }
                }
            }
        } else if (call.active && motion) {
            val level = sqrt(remoteAudioLevel().coerceIn(0f, 1f))
            val envelope = animateFloatAsState(level, tween(if (level == 0f) 260 else 110),
                label = "Remote voice")
            Canvas(Modifier.matchParentSize()) {
                val amplitude = envelope.value
                if (amplitude > .01f) {
                    drawCircle(colors.accent.copy(alpha = amplitude * .22f),
                        45.dp.toPx() + 23.dp.toPx() * amplitude)
                    drawCircle(colors.accent.copy(alpha = amplitude * .7f),
                        45.dp.toPx() + 28.dp.toPx() * amplitude, style = Stroke(1.5.dp.toPx()))
                    drawCircle(colors.accent.copy(alpha = amplitude * .35f),
                        45.dp.toPx() + 17.dp.toPx() * amplitude, style = Stroke(1.dp.toPx()))
                }
            }
        }
        CallPortrait(call, colors, CallDesign.avatarSize)
    }
}

@Composable
private fun CallToggle(
    label: String, icon: UiIcon, active: Boolean, colors: AndroidColors, enabled: Boolean = true,
    /** 読み上げの名前。ラベルだけでは操作が分からないとき（カメラのオン・オフなど）に渡す。 */
    description: String? = null,
    unknown: Boolean = false,
    toggle: () -> Unit,
) {
    val interactions = remember { MutableInteractionSource() }
    val ink = if (active) Color.Black else colors.foreground
    val shape = if (active) CallDesign.selectedControlShape else CallDesign.defaultControlShape
    // 文字も押せるまま、波紋はアイコンの面の中央から広げる。
    Column(
        Modifier.widthIn(min = CallDesign.dockItemWidth).heightIn(min = AndroidControlSize.target)
            .then(if (unknown) Modifier.clickable(interactions, indication = null, enabled = enabled, role = Role.Button, onClick = toggle)
                else Modifier.toggleable(active, interactions, indication = null, enabled = enabled, role = Role.Switch) { toggle() })
            .then(if (description != null) Modifier.semantics { contentDescription = description } else Modifier)
            .alpha(if (enabled) 1f else .45f),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(CallDesign.dockGap),
    ) {
        Box(
            Modifier.size(
                width = if (active) CallDesign.dockItemWidth else CallDesign.dockControlSize,
                height = CallDesign.dockControlSize,
            ).clip(shape).background(if (active) colors.accent else colors.settingsSurface)
                .indication(interactions, ripple(bounded = false, color = ink)),
            contentAlignment = Alignment.Center,
        ) {
            UiGlyph(icon, ink)
        }
        Text(label, color = colors.foreground, fontSize = CallDesign.labelSize, fontWeight = AndroidWeights.emphasis,
            textAlign = TextAlign.Center)
    }
}

@Composable
internal fun IncomingCallAction(label: String, icon: UiIcon, fill: Color, colors: AndroidColors, action: () -> Unit) {
    val interactions = remember { MutableInteractionSource() }
    Column(
        Modifier.clickable(interactions, indication = null, role = Role.Button, onClick = action),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(CallDesign.identityGap),
    ) {
        Box(Modifier.size(CallDesign.incomingButtonSize).testTag("incoming-call-$label")
            .clip(CircleShape).background(fill).indication(interactions, ripple(bounded = false, color = Color.White)),
            contentAlignment = Alignment.Center) {
            UiGlyph(icon, Color.White, iconSize = CallDesign.incomingIconSize)
        }
        Text(label, color = colors.foreground, fontSize = CallDesign.incomingLabelSize, fontWeight = AndroidWeights.emphasis,
            textAlign = TextAlign.Center)
    }
}


@Composable
fun CallPortrait(call: AndroidScreen.Call, colors: AndroidColors, size: Dp) {
    val modifier = Modifier.size(size).clip(CircleShape).testTag("call-avatar")
    if (call.avatar != null || call.hasUser) UserAvatar(call.caller, call.avatar, modifier,
        colors.headerLight, colors.foreground, (size.value * .36f).sp, AndroidWeights.userName)
    else if (call.channelRoom) Box(modifier.background(colors.headerLight), contentAlignment = Alignment.Center) {
        UiGlyph(UiIcon.Channels, colors.foreground, size * .48f)
    } else ZooBadge(colors, modifier)
}

data class CallPeer(
    val name: String,
    val state: String?,
    val muted: Boolean = false,
    /** 通信状況のシートを開いている間だけ入る（WebView の音声エンジンが 2 秒ごとに集計する）。 */
    val stats: CallPeerStats? = null,
    /** false なら測れない（SFU に移ってメッシュの接続がない）ので、品質と数値の行を出さない。 */
    val measured: Boolean = true,
)

/** 通信状況（Web の CallStatusPanel と同じ項目）。IP・mDNS 名・TURN の URL は持たない。 */
data class CallConnection(
    val serverConnected: Boolean,
    val peers: List<CallPeer>,
    val callConnected: Boolean = serverConnected,
    val micTrackState: String? = null,
    /** 最後に heartbeat が成功してからの秒数。まだなければ null。 */
    val heartbeatAgeSeconds: Long? = null,
    val heartbeatFailures: Int = 0,
    /** `stun`・`turn`・`turns`。 */
    val iceServerKinds: List<String> = emptyList(),
    val videoQuality: String? = null,
)

internal enum class CallQuality(val key: String, val fallback: String, val color: Color) {
    Good("call.qualityGood", "良好", Color(0xff10b981)),
    Fair("call.qualityFair", "やや不安定", Color(0xfff59e0b)),
    Poor("call.qualityPoor", "不安定", Color(0xffdc2626)),
    Unknown("call.qualityUnknown", "計測中", Color(0x66888888)),
}

/** Web の assessQuality と同じしきい値（遅延 150 / 400 ms、ロス 3 / 10 %）。 */
internal fun callQuality(stats: CallPeerStats?): CallQuality {
    if (stats == null || (stats.rttMs == null && stats.lossRatio == null)) return CallQuality.Unknown
    val rtt = stats.rttMs ?: 0.0
    val loss = stats.lossRatio ?: 0.0
    return when {
        rtt > 400 || loss > .1 -> CallQuality.Poor
        rtt > 150 || loss > .03 -> CallQuality.Fair
        else -> CallQuality.Good
    }
}

internal fun formatCallMs(value: Double?) = value?.let { "${it.roundToLong()} ms" } ?: "-"
internal fun formatCallPercent(value: Double?) = value?.let {
    val tenths = (it * 1000).roundToLong()
    "${tenths / 10}.${tenths % 10}%"
} ?: "-"
internal fun formatCallKbps(value: Double?) = value?.let { "${it.roundToLong()} kbps" } ?: "-"
data class CallInviteOption(val id: String, val name: String)
data class CallInvites(
    val candidates: List<CallInviteOption>,
    val pending: List<CallInviteOption>,
    val slots: Int,
    val busy: Boolean,
    val error: Boolean,
)

private enum class CallSheet { Connection, Invites, AudioProcessing }

/**
 * ロック画面の着信（IncomingCallActivity）の外枠。MainActivity の翻訳と文字スタイルは別の Activity に届かないので、
 * 表示言語の翻訳と localeList（[ProvideAppTextStyle]、通常の画面の [AndroidShell] と同じ）をここで渡す。
 */
@Composable
fun IncomingCallFrame(
    language: String,
    translate: (String, Array<out Pair<String, String>>) -> String,
    colors: AndroidColors,
    content: @Composable () -> Unit,
) {
    CompositionLocalProvider(LocalAndroidTranslation provides translate) {
        ProvideAppTextStyle(language) {
            Box(Modifier.fillMaxSize().background(colors.background).safeDrawingPadding()) { content() }
        }
    }
}

@Composable
fun CallPage(
    call: AndroidScreen.Call, colors: AndroidColors, motion: Boolean,
    remoteAudioLevel: () -> Float, dispatch: (AndroidUiAction) -> Unit,
    answerLabel: String = androidLabel("call.accept", "応答"), dismissLabel: String = androidLabel("call.decline", "拒否"),
) {
    var sheet by remember(call.incoming) { mutableStateOf<CallSheet?>(null) }
    val status = call.participantCount?.let {
        androidLabel("call.participantCount", "${it}人が参加中", "count" to it.toString())
    } ?: call.status ?: when {
        call.incoming -> androidLabel("sip.status.incoming", "着信中")
        call.active -> androidLabel("call.inCall", "通話中")
        else -> androidLabel("sip.status.dialing", "呼出中")
    }
    val video = call.video.takeIf { !call.incoming && call.active }
    if (video != null && call.videoFullscreen) FullscreenVideoPage(video, dispatch)
    else if (video != null) VideoCallPage(call, status, video, colors, dispatch) { sheet = it }
    else VoiceCallPage(call, status, colors, motion, remoteAudioLevel, dispatch, answerLabel, dismissLabel) { sheet = it }

    val close = { sheet = null }
    when (sheet) {
        CallSheet.Connection -> call.connection?.let { ConnectionSheet(it, call.muted, colors, close, dispatch) }
        CallSheet.Invites -> call.invites?.let { InviteSheet(it, colors, close, dispatch) }
        CallSheet.AudioProcessing -> call.audioProcessing?.let { AudioProcessingSheet(it, colors, close, dispatch) }
        null -> Unit
    }
}

@Composable
fun MinimizedCallBar(call: AndroidScreen.Call, colors: AndroidColors, expand: () -> Unit) {
    Row(Modifier.fillMaxWidth().background(colors.background).padding(horizontal = CallDesign.minimizedInset),
        verticalAlignment = Alignment.CenterVertically) {
        Column(Modifier.weight(1f).padding(end = CallDesign.identityGap)) {
            Text(call.status.orEmpty(), color = colors.secondary)
            muteIssue(call)?.let { message ->
                Text(message, Modifier.semantics { liveRegion = LiveRegionMode.Polite },
                    color = colors.destructive, fontSize = CallDesign.incomingLabelSize)
            }
        }
        UiIconButton(UiIcon.Phone, androidLabel("androidPhone.expandCall", "通話を開く"), colors.foreground,
            expand, fill = colors.quietSurface)
    }
}

@Composable
private fun muteIssue(call: AndroidScreen.Call): String? = when {
    call.muteUnconfirmed -> androidLabel("call.muteUnconfirmed", "ミュートの状態を確認できません")
    call.muteFailed -> androidLabel("call.muteFailed", "ミュートを切り替えられませんでした")
    else -> null
}

@Composable
private fun VoiceCallPage(
    call: AndroidScreen.Call, status: String, colors: AndroidColors, motion: Boolean,
    remoteAudioLevel: () -> Float, dispatch: (AndroidUiAction) -> Unit,
    answerLabel: String, dismissLabel: String, openSheet: (CallSheet) -> Unit,
) {
    Box(
        Modifier.fillMaxSize().background(Brush.verticalGradient(
            0f to colors.quietSurface, 0.7f to colors.background,
        )),
        contentAlignment = Alignment.Center,
    ) {
        BoxWithConstraints(
            Modifier.widthIn(max = CallDesign.contentMaxWidth).fillMaxSize()
                .padding(horizontal = CallDesign.outerInset, vertical = CallDesign.verticalInset),
        ) {
            val showMenu = !call.incoming && (call.minimize || call.pictureInPicture || call.connection != null ||
                call.invites != null || call.audioProcessing != null)
            val identityHeight = compactCallIdentityHeight(call)
            val dockFixedHeight = CallDesign.dockControlSize + CallDesign.sectionGap * 2
            val menuHeight = if (showMenu) AndroidControlSize.target + CallDesign.sectionGap else 0.dp
            val shortScreen = maxHeight <= CallDesign.compactHeight ||
                (!call.incoming && maxHeight / 2 < identityHeight + dockFixedHeight + menuHeight)
            val sectionGap = if (shortScreen) CallDesign.identityGap else CallDesign.sectionGap
            val availableForDock = maxHeight - identityHeight - CallDesign.dockControlSize - CallDesign.sectionGap - sectionGap
            val controlsMax = (availableForDock - if (shortScreen) 0.dp else menuHeight)
                .coerceAtLeast(AndroidControlSize.target).coerceAtMost(maxHeight / 2)
            Column(Modifier.fillMaxSize(), horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(sectionGap)) {
                if (showMenu && !shortScreen) Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.CenterEnd) {
                    CallMenu(call, colors, dispatch, openSheet)
                }
                BoxWithConstraints(Modifier.fillMaxWidth().weight(1f), contentAlignment = Alignment.Center) {
                    val portraitHeight = with(LocalDensity.current) {
                        identityHeight + CallDesign.avatarFrame + CallDesign.identityGap * 3 +
                            (CallDesign.callerLineHeight.toDp() - CallDesign.compactCallerLineHeight.toDp())
                    }
                    val compact = shortScreen || maxHeight < portraitHeight
                    val menuBesideIdentity = showMenu && shortScreen
                    Column(
                        Modifier.fillMaxWidth()
                            .padding(horizontal = if (menuBesideIdentity) AndroidControlSize.target else 0.dp)
                            .verticalScroll(rememberScrollState()),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(if (compact) CallDesign.compactIdentityGap else CallDesign.identityGap),
                    ) {
                        if (!compact) CallAvatar(call, colors, motion, remoteAudioLevel)
                        Text(
                            if (compact || call.incomingChannel.isBlank()) call.caller else "#${call.incomingChannel}",
                            Modifier.semantics { heading() }, color = colors.foreground,
                            fontSize = if (compact) CallDesign.compactCallerSize else CallDesign.callerSize,
                            lineHeight = if (compact) CallDesign.compactCallerLineHeight else CallDesign.callerLineHeight,
                            fontWeight = AndroidWeights.emphasis, textAlign = TextAlign.Center,
                            maxLines = if (compact) 1 else Int.MAX_VALUE, overflow = TextOverflow.Ellipsis,
                        )
                        if (!compact && call.incomingChannel.isNotBlank()) Text(
                            androidLabel("call.incomingChannel", "${call.caller} さんが通話に招待しています", "name" to call.caller),
                            color = colors.foreground, textAlign = TextAlign.Center,
                        )
                        Text(status, color = colors.secondary, fontSize = CallDesign.statusSize,
                            lineHeight = CallDesign.statusLineHeight, textAlign = TextAlign.Center,
                            maxLines = if (compact) 1 else Int.MAX_VALUE, overflow = TextOverflow.Ellipsis)
                        call.connectedAt?.let { CallDuration(it, colors) }
                        if (compact && call.incomingChannel.isNotBlank()) Text(
                            "#${call.incomingChannel}", color = colors.secondary, maxLines = 1, overflow = TextOverflow.Ellipsis,
                        )
                    }
                    if (menuBesideIdentity) Box(Modifier.align(Alignment.TopEnd)) {
                        CallMenu(call, colors, dispatch, openSheet)
                    }
                }
                if (call.incoming) {
                    Row(
                        Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(CallDesign.sectionGap),
                    ) {
                        Box(Modifier.weight(1f), contentAlignment = Alignment.TopCenter) {
                            IncomingCallAction(answerLabel, UiIcon.Phone, CallDesign.answerFill, colors) { dispatch(AndroidUiAction.Answer) }
                        }
                        Box(Modifier.weight(1f), contentAlignment = Alignment.TopCenter) {
                            IncomingCallAction(dismissLabel, UiIcon.PhoneOff, CallDesign.hangUpFill, colors) { dispatch(AndroidUiAction.HangUp) }
                        }
                    }
                } else CallDock(call, colors, dispatch, controlsMax)
            }
        }
    }
}

@Composable
private fun compactCallIdentityHeight(call: AndroidScreen.Call): Dp = with(LocalDensity.current) {
    // 日本語などのフォールバックフォントで行が指定の高さを超える場合の余白も確保する。
    CallDesign.compactCallerLineHeight.toDp() + CallDesign.statusLineHeight.toDp() + CallDesign.compactIdentityGap + CallDesign.identityGap +
        if (call.connectedAt != null) CallDesign.clockLineHeight.toDp() + CallDesign.compactIdentityGap else 0.dp
}

@Composable
private fun CallDuration(connectedAt: TimeMark, colors: AndroidColors) {
    val elapsed by produceState(connectedAt.elapsedNow().inWholeSeconds, connectedAt) {
        while (true) {
            val millis = connectedAt.elapsedNow().inWholeMilliseconds.coerceAtLeast(0)
            value = millis / 1_000
            delay(1_000 - millis % 1_000)
        }
    }
    val minutes = (elapsed / 60).toString().padStart(2, '0')
    val seconds = (elapsed % 60).toString().padStart(2, '0')
    Text("$minutes:$seconds", color = colors.foreground, fontSize = CallDesign.clockSize, lineHeight = CallDesign.clockLineHeight,
        fontWeight = AndroidWeights.label, style = androidx.compose.material3.LocalTextStyle.current.merge(
            TextStyle(fontFeatureSettings = "tnum"),
        ))
}

@Composable
private fun CallDock(call: AndroidScreen.Call, colors: AndroidColors, dispatch: (AndroidUiAction) -> Unit, controlsMax: Dp) {
    Column(Modifier.width(IntrinsicSize.Max), verticalArrangement = Arrangement.spacedBy(CallDesign.sectionGap)) {
        Box(Modifier.heightIn(max = controlsMax).verticalScroll(rememberScrollState())) {
            CallControls(call, colors, dispatch)
        }
        CallEndAction(dispatch)
    }
}

/**
 * 発信中・通話中の操作。音声だけの画面と映像の画面で共有する。
 */
@Composable
private fun CallControls(call: AndroidScreen.Call, colors: AndroidColors, dispatch: (AndroidUiAction) -> Unit) {
    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(CallDesign.sectionGap)) {
        // 大きい文字などで狭い幅に収まらなければ、折り返す（ミュートは折り返しても右端）
        CallControlRow(
            Modifier.fillMaxWidth().background(colors.quietSurface, CallDesign.dockShape).padding(CallDesign.dockInset),
            gap = CallDesign.dockGap,
        ) {
            // 並びは左から スピーカー・カメラ・ミュート（ミュートは右端）。前面・背面の切り替えは、自分の映像の右上に置く
            CallToggle(androidLabel("call.speakerLabel", "スピーカー"), if (call.speaker) UiIcon.Speaker else UiIcon.SpeakerOff, call.speaker, colors, enabled = !call.speakerPending) {
                dispatch(AndroidUiAction.SpeakerCall)
            }
            call.camera?.let { camera ->
                CallToggle(androidLabel("call.cameraLabel", "カメラ"), if (camera.on) UiIcon.Videocam else UiIcon.VideocamOff, camera.on, colors,
                    // 開始・切り替えの途中もオフにできる（押すとすぐ止める）
                    enabled = camera.enabled || camera.on || camera.busy,
                    description = if (camera.on || camera.busy) androidLabel("call.cameraOff", "カメラをオフにする") else androidLabel("call.cameraOn", "カメラをオンにする")) {
                    dispatch(AndroidUiAction.ToggleCamera)
                }
            }
            val muteOn = call.muted && !call.muteUnconfirmed
            CallToggle(androidLabel("call.mute", "ミュート"), if (muteOn) UiIcon.MicOff else UiIcon.Mic,
                muteOn, colors, enabled = !call.mutePending, unknown = call.muteUnconfirmed) {
                dispatch(AndroidUiAction.MuteCall)
            }
        }
        val muteNotice = if (call.mutePending && !call.muteUnconfirmed) {
            androidLabel("call.mutePending", "ミュートを切り替えています…")
        } else muteIssue(call)
        if (muteNotice != null) CallControlNotice(muteNotice, colors)
        if (call.speakerPending || call.speakerFailed) {
            CallControlNotice(if (call.speakerPending) androidLabel("call.speakerPending", "音声の出力先を切り替えています…")
                else androidLabel("call.speakerFailed", "音声の出力先を切り替えられませんでした"), colors)
        }
        call.camera?.let { camera ->
            val message = when {
                camera.error -> androidLabel("call.cameraFailed", "カメラを開始できませんでした。")
                !camera.enabled -> camera.disabledReason
                else -> null
            }
            if (message != null) Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                Text(message, Modifier.weight(1f), color = colors.secondary, fontSize = 13.sp, textAlign = TextAlign.Center)
                if (camera.error) UiIconButton(UiIcon.Close, androidLabel("common.close", "閉じる"), colors.secondary,
                    { dispatch(AndroidUiAction.DismissCameraError) })
            }
        }
    }
}

@Composable
private fun CallControlNotice(message: String, colors: AndroidColors) {
    Text(message, Modifier.fillMaxWidth().semantics { liveRegion = LiveRegionMode.Polite },
        color = colors.secondary, fontSize = CallDesign.incomingLabelSize, textAlign = TextAlign.Center)
}

/**
 * 通話の操作を 1 行に並べる。収まらなければ、同じ幅の列の格子にして、最後の行を埋める（ミュートを右下に置く）。
 * FlowRow は行ごとに中央へ寄せるので、折り返すと最後のミュートが右端から外れる。
 */
@Composable
private fun CallControlRow(modifier: Modifier, gap: Dp, content: @Composable () -> Unit) {
    Layout(content, modifier, remember(gap) { CallControlRowPolicy(gap) })
}

/** 内容の幅（IntrinsicSize.Max）は 1 行に並べた幅にする。既定の求め方では、格子に折り返した幅になる。 */
private class CallControlRowPolicy(private val gap: Dp) : MeasurePolicy {
    override fun IntrinsicMeasureScope.maxIntrinsicWidth(measurables: List<IntrinsicMeasurable>, height: Int): Int =
        measurables.sumOf { it.maxIntrinsicWidth(height) } + gap.roundToPx() * (measurables.size - 1).coerceAtLeast(0)

    override fun IntrinsicMeasureScope.minIntrinsicWidth(measurables: List<IntrinsicMeasurable>, height: Int): Int =
        measurables.maxOfOrNull { it.minIntrinsicWidth(height) } ?: 0

    override fun MeasureScope.measure(measurables: List<Measurable>, constraints: Constraints): MeasureResult {
        val items = measurables.map { it.measure(constraints.copy(minWidth = 0, minHeight = 0)) }
        val gapPx = gap.roundToPx()
        val rowGap = gapPx
        val cell = items.maxOfOrNull { it.width } ?: 0
        val width = if (constraints.hasBoundedWidth) constraints.maxWidth else items.sumOf { it.width } + gapPx * (items.size - 1).coerceAtLeast(0)
        val n = items.size
        // 1 行に収まらなければ、収まる列数で行数を決め、各行の数をならす（4 つなら 2 × 2）
        val fit = ((width + gapPx) / (cell + gapPx).coerceAtLeast(1)).coerceIn(1, n.coerceAtLeast(1))
        val columns = if (items.sumOf { it.width } + gapPx * (n - 1) <= width) n.coerceAtLeast(1)
            else ((n + fit - 1) / fit).let { rowCount -> (n + rowCount - 1) / rowCount }
        // 後ろから詰めて、最後の行（ミュートを含む）を埋める
        val rows = items.reversed().chunked(columns).map { it.reversed() }.reversed()
        val heights = rows.map { row -> row.maxOf { it.height } }
        val height = heights.sum() + rowGap * (rows.size - 1).coerceAtLeast(0)
        return layout(width, height) {
            var y = 0
            rows.forEachIndexed { index, row ->
                // 1 行なら内容の幅で中央に、格子なら同じ幅の列にそろえる（最後の行は埋まっているので右端がミュート）
                val gridWidth = if (rows.size == 1) row.sumOf { it.width } + gapPx * (row.size - 1) else columns * cell + gapPx * (columns - 1)
                val left = (width - gridWidth) / 2
                if (rows.size == 1) {
                    var x = left
                    row.forEach { it.placeRelative(x, y + (heights[index] - it.height) / 2); x += it.width + gapPx }
                } else {
                    // 埋まっていない最初の行は、列の格子の中で中央に寄せる
                    val offset = (columns - row.size) * (cell + gapPx) / 2
                    row.forEachIndexed { i, item ->
                        val x = left + offset + i * (cell + gapPx) + (cell - item.width) / 2
                        item.placeRelative(x, y + (heights[index] - item.height) / 2)
                    }
                }
                y += heights[index] + rowGap
            }
        }
    }
}

@Composable
private fun CallEndAction(dispatch: (AndroidUiAction) -> Unit) {
    Button(
        onClick = { dispatch(AndroidUiAction.HangUp) },
        modifier = Modifier.fillMaxWidth().heightIn(min = CallDesign.dockControlSize),
        shape = CircleShape,
        colors = ButtonDefaults.buttonColors(containerColor = CallDesign.hangUpFill, contentColor = Color.White),
    ) {
        UiGlyph(UiIcon.PhoneOff, Color.White)
        Spacer(Modifier.width(CallDesign.dockGap))
        Text(androidLabel("android.call.end", "通話を終了"), fontWeight = AndroidWeights.emphasis)
    }
}

/**
 * 映像がある通話の画面。相手の映像タイルと自分のカメラ（通話エンジンの WebView が描く）を上に広く取り、
 * 操作は音声だけの画面と同じものを下に置く。
 */
@Composable
private fun VideoCallPage(
    call: AndroidScreen.Call, status: String, video: @Composable () -> Unit, colors: AndroidColors,
    dispatch: (AndroidUiAction) -> Unit, openSheet: (CallSheet) -> Unit,
) {
    BoxWithConstraints(Modifier.fillMaxSize().background(colors.background).padding(horizontal = 16.dp, vertical = 8.dp)) {
        // 低い画面・横向き・大きい文字でも終了ボタンを常に画面内に残す。Column は重みのない子を先に測るので、
        // 操作と終了ボタンを重みのない下の組にして先に高さを取り、見出しと映像は残りの高さ（重み）に置く。
        // 短い画面でも名前・状態・時間の行を確保する。さらに高さが足りないときは見出しをスクロールする。
        val headerMax = (maxHeight / 4).coerceAtLeast(compactCallIdentityHeight(call))
        // 操作は高さの半分（終了ボタンの分を除く。小さくても 1 段分）まで。ただし終了ボタンと間隔の分は必ず残す
        val controlsMax = (maxHeight / 2 - AndroidControlSize.target).coerceAtLeast(AndroidControlSize.target)
            .coerceAtMost((maxHeight - AndroidControlSize.target - 12.dp).coerceAtLeast(0.dp))
        Column(
            Modifier.fillMaxSize(),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Column(Modifier.fillMaxWidth().weight(1f), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                Row(Modifier.fillMaxWidth().heightIn(max = headerMax).verticalScroll(rememberScrollState()),
                    verticalAlignment = Alignment.CenterVertically) {
                    Column(Modifier.weight(1f)) {
                        Text(call.caller, color = colors.foreground, fontSize = 20.sp, fontWeight = AndroidWeights.emphasis, maxLines = 1,
                            overflow = TextOverflow.Ellipsis)
                        Text(status, color = colors.secondary, fontSize = CallDesign.statusSize, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        call.connectedAt?.let { CallDuration(it, colors) }
                    }
                    CallMenu(call, colors, dispatch, openSheet)
                }
                Box(Modifier.fillMaxWidth().weight(1f).clip(RoundedCornerShape(16.dp)).background(Color.Black).testTag("call-video")) { video() }
            }
            // 通話の主要操作は内容幅で中央に置く（docs/android-design.md）。終了ボタンは操作と同じ幅にする
            CallDock(call, colors, dispatch, controlsMax)
        }
    }
}

/**
 * 映像タイルを横向きの全画面で出す（docs/calls.md「Android」）。タイルの全画面ボタンはエンジンの WebView が描き、
 * 押されると `video_fullscreen` が届く。拡大の操作（− ・スライダー・＋、ピンチ、パン、ダブルタップ）も WebView が描く。
 *
 * WebView の Fullscreen API（`WebChromeClient.onShowCustomView`）ではなく、Kotlin 側で向きを横に固定して映像の WebView だけを
 * 全面のダイアログに移す。理由: 向きとシステムバーをこの Composable の寿命に結びつけられ、閉じる・戻る・通話の終了・
 * 着信への切り替え・通話画面をしまう、のどれで画面を離れても onDispose で必ず元に戻せる。Fullscreen API では
 * WebView が別のビューを差し出し、その解除を WebView のコールバックに頼ることになり、音声も動かしている同じ WebView を
 * 通話画面から外す経路が増える。MainActivity は向きの変更で作り直さない（configChanges）ので、横向きにしても通話は続く。
 */
@Composable
private fun FullscreenVideoPage(video: @Composable () -> Unit, dispatch: (AndroidUiAction) -> Unit) {
    val activity = LocalContext.current.findActivity()
    val exit by rememberUpdatedState { dispatch(AndroidUiAction.ExitVideoFullscreen) }
    DisposableEffect(activity) {
        val previous = activity?.requestedOrientation
        activity?.requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
        onDispose {
            if (activity != null && previous != null) activity.requestedOrientation = previous
            // 通話画面をしまった・着信に切り替わったなど、閉じる操作以外で離れたときも全画面を閉じる（拡大は 100% に戻る）
            exit()
        }
    }
    Dialog(onDismissRequest = { exit() }, properties = DialogProperties(
        usePlatformDefaultWidth = false, decorFitsSystemWindows = false,
    )) {
        val window = (LocalView.current.parent as? DialogWindowProvider)?.window
        DisposableEffect(window) {
            val controller = window?.let { WindowCompat.getInsetsController(it, it.decorView) }
            controller?.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
            controller?.hide(WindowInsetsCompat.Type.systemBars())
            onDispose { controller?.show(WindowInsetsCompat.Type.systemBars()) }
        }
        Box(Modifier.fillMaxSize().background(Color.Black).testTag("call-video-fullscreen")) { video() }
    }
}

private tailrec fun Context.findActivity(): Activity? = when (this) {
    is Activity -> this
    is ContextWrapper -> baseContext.findActivity()
    else -> null
}

@Composable
private fun CallMenu(
    call: AndroidScreen.Call,
    colors: AndroidColors,
    dispatch: (AndroidUiAction) -> Unit,
    openSheet: (CallSheet) -> Unit,
) {
    var expanded by remember { mutableStateOf(false) }
    Box {
        UiIconButton(UiIcon.More, androidLabel("messages.more", "その他の操作"), colors.foreground, { expanded = true })
        ZooDropdownMenu(colors, expanded, onDismissRequest = { expanded = false }) {
            // 前面・背面の切り替えは自分の映像の右上にも置くが、低い画面ではタイルが小さく押せないので、メニューにも置く
            call.camera?.takeIf { it.on && it.switchable && !it.busy }?.let {
                MenuOption(androidLabel("call.cameraSwitchDescription", "前面と背面のカメラを切り替える"), colors, UiIcon.CameraSwitch) {
                    expanded = false
                    dispatch(AndroidUiAction.SwitchCamera)
                }
            }
            if (call.invites != null) MenuOption(androidLabel("call.inviteButton", "メンバーを招待"), colors, UiIcon.Person) {
                expanded = false
                openSheet(CallSheet.Invites)
            }
            if (call.connection != null) MenuOption(androidLabel("call.statusButton", "通信状況"), colors) {
                expanded = false
                openSheet(CallSheet.Connection)
            }
            if (call.audioProcessing != null) MenuOption(androidLabel("call.audioProcessingTitle", "音声処理"), colors, UiIcon.Mic) {
                expanded = false
                openSheet(CallSheet.AudioProcessing)
            }
            if (call.minimize) MenuOption(androidLabel("android.call.minimize", "通話画面をしまう"), colors, UiIcon.Minimize) {
                expanded = false
                dispatch(AndroidUiAction.MinimizeCall)
            }
            if (call.pictureInPicture) MenuOption(androidLabel("android.call.pictureInPicture", "通話を小窓で表示"), colors, UiIcon.Float) {
                expanded = false
                dispatch(AndroidUiAction.FloatCall)
            }
        }
    }
}

@Composable
private fun CallSheetTitle(title: String, colors: AndroidColors, close: () -> Unit) {
    Row(Modifier.fillMaxWidth().padding(start = 16.dp, end = 8.dp), verticalAlignment = Alignment.CenterVertically) {
        Text(title, Modifier.weight(1f), color = colors.foreground, fontWeight = AndroidWeights.emphasis, fontSize = 22.sp)
        UiIconButton(UiIcon.Close, androidLabel("common.close", "閉じる"), colors.secondary, close)
    }
}

@Composable
private fun ConnectionSheet(
    connection: CallConnection,
    muted: Boolean,
    colors: AndroidColors,
    close: () -> Unit,
    dispatch: (AndroidUiAction) -> Unit,
) {
    // 開いていて、画面が見えている間だけ、音声エンジンに統計を集めてもらう（Web と同じく 2 秒ごと）。
    // ホームに戻るなどで Activity が止まったら止め、シートを開いたまま戻ったら再開する。
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    DisposableEffect(lifecycle) {
        val observer = LifecycleEventObserver { _, event ->
            when (event) {
                Lifecycle.Event.ON_START -> dispatch(AndroidUiAction.WatchCallDiagnostics(true))
                Lifecycle.Event.ON_STOP -> dispatch(AndroidUiAction.WatchCallDiagnostics(false))
                else -> Unit
            }
        }
        // 追加した時点で STARTED 以上なら、ON_START がすぐに届く。
        lifecycle.addObserver(observer)
        onDispose {
            lifecycle.removeObserver(observer)
            dispatch(AndroidUiAction.WatchCallDiagnostics(false))
        }
    }
    val title = androidLabel("call.statusButton", "通信状況")
    val connected = androidLabel("call.diagConnected", "接続済み")
    val connecting = androidLabel("call.connecting", "接続中…")
    val disconnected = androidLabel("call.diagDisconnected", "未接続")
    val yes = androidLabel("call.diagYes", "あり")
    val no = androidLabel("call.diagNo", "なし")
    val mutedLabel = androidLabel("call.muted", "ミュート中")
    val stateLabel = androidLabel("call.diagState", "接続状態")
    val empty = androidLabel("call.diagNoPeers", "接続中の参加者はいません")
    val rows = listOf(
        "route" to androidLabel("call.diagRoute", "経路"),
        "rtt" to androidLabel("call.diagRtt", "遅延"),
        "loss" to androidLabel("call.lossIn", "音声ロス（受信・累計）"),
        "sentLoss" to androidLabel("call.lossOut", "音声ロス（送信・直近）"),
        "jitter" to androidLabel("call.diagJitter", "ジッタ"),
        "inbound" to androidLabel("call.diagInbound", "受信"),
        "outbound" to androidLabel("call.diagOutbound", "送信"),
    )
    val qualities = CallQuality.entries.associateWith { androidLabel(it.key, it.fallback) }
    ActionSheet(colors, close, skipPartial = true, containerColor = colors.audioProcessingSheetSurface) {
        LazyColumn(Modifier.fillMaxWidth().testTag("call-connection-sheet"), contentPadding = PaddingValues(bottom = 16.dp)) {
            item { CallSheetTitle(title, colors, close) }
            connection.videoQuality?.let { mode ->
                item {
                    DiagnosticsHeading(androidLabel("call.videoMode", "映像の送信"), colors)
                    val modes = listOf("auto" to androidLabel("call.qualityAuto", "自動"),
                        "save" to androidLabel("call.qualitySave", "通信量を節約"),
                        "voice" to androidLabel("call.qualityVoice", "音声優先"))
                    for ((key, label) in modes) Box(Modifier.padding(horizontal = SettingsDesign.inset)) {
                        MenuOption(label, colors, chosen = mode == key, selectedSurface = colors.audioProcessingSheetCard) {
                            dispatch(AndroidUiAction.SetCallQuality(key))
                        }
                    }
                }
            }
            item { DiagnosticsHeading(androidLabel("call.diagMe", "自分"), colors) }
            item { DiagnosticsRow(stateLabel, if (connection.callConnected) connected else connecting, colors) }
            item { DiagnosticsRow(androidLabel("call.diagMuted", "ミュート"), if (muted) yes else no, colors) }
            item { DiagnosticsRow(androidLabel("call.diagMicTrack", "マイク"), connection.micTrackState ?: "-", colors) }
            item { DiagnosticsHeading(androidLabel("call.diagServer", "サーバー"), colors) }
            item {
                DiagnosticsRow(androidLabel("call.diagServerConn", "通話サーバー"),
                    if (connection.serverConnected) connected else disconnected, colors)
            }
            item {
                DiagnosticsRow(androidLabel("call.diagHeartbeat", "最終 heartbeat"),
                    connection.heartbeatAgeSeconds?.let { "${it}s" } ?: "-", colors)
            }
            item { DiagnosticsRow(androidLabel("call.diagHeartbeatFailures", "失敗回数"), connection.heartbeatFailures.toString(), colors) }
            item {
                DiagnosticsRow(androidLabel("call.diagIce", "ICE サーバー"),
                    connection.iceServerKinds.joinToString(", ") { it.uppercase() }.ifEmpty { "-" }, colors)
            }
            item { DiagnosticsHeading(androidLabel("call.diagPeers", "参加者との通信"), colors) }
            if (connection.peers.isEmpty()) item { DiagnosticsRow(empty, "", colors) }
            items(connection.peers) { peer ->
                val stats = peer.stats
                val quality = callQuality(stats)
                Column(Modifier.fillMaxWidth().padding(top = 8.dp)) {
                    Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 4.dp),
                        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Box(Modifier.size(8.dp).background(if (peer.measured) quality.color else CallQuality.Unknown.color, CircleShape))
                        Text(if (peer.muted) "${peer.name} · $mutedLabel" else peer.name, Modifier.weight(1f),
                            color = colors.foreground, fontSize = 15.sp, fontWeight = AndroidWeights.emphasis)
                        if (peer.measured) Text(qualities.getValue(quality), color = colors.secondary, fontSize = 13.sp)
                    }
                    val state = stats?.let { "${it.connectionState} / ${it.iceState}" } ?: when (peer.state) {
                        "connected" -> connected
                        "disconnected", "failed", "closed" -> disconnected
                        else -> connecting
                    }
                    DiagnosticsRow(stateLabel, state, colors)
                    if (peer.measured) for ((key, label) in rows) {
                        val value = when (key) {
                            "route" -> stats?.candidateType ?: "-"
                            "rtt" -> formatCallMs(stats?.rttMs)
                            "loss" -> formatCallPercent(stats?.lossRatio)
                            "sentLoss" -> formatCallPercent(stats?.outboundLossRatio)
                            "jitter" -> formatCallMs(stats?.jitterMs)
                            "inbound" -> formatCallKbps(stats?.inboundKbps)
                            else -> formatCallKbps(stats?.outboundKbps)
                        }
                        DiagnosticsRow(label, value, colors)
                    }
                }
            }
        }
    }
}

/** 通話中の音声処理。設定の子画面と同じ項目を、同じ操作（OpenSetting・Toggle）で切り替える。 */
@Composable
private fun AudioProcessingSheet(
    groups: List<SettingsGroup>,
    colors: AndroidColors,
    close: () -> Unit,
    dispatch: (AndroidUiAction) -> Unit,
) {
    ActionSheet(colors, close, skipPartial = true, containerColor = colors.audioProcessingSheetSurface) {
        AudioProcessingSheetContent(groups, colors, close, dispatch)
    }
}

/** 音声処理のシートの中身。キャプチャのテストからも描く（Robolectric ではシートの窓を描けないため）。 */
@Composable
fun AudioProcessingSheetContent(
    groups: List<SettingsGroup>,
    colors: AndroidColors,
    close: () -> Unit,
    dispatch: (AndroidUiAction) -> Unit,
) {
    val title = androidLabel("call.audioProcessingTitle", "音声処理")
    LazyColumn(Modifier.fillMaxWidth(), contentPadding = PaddingValues(bottom = 16.dp), verticalArrangement = Arrangement.spacedBy(16.dp)) {
        item { CallSheetTitle(title, colors, close) }
        items(groups) { group ->
            Box(Modifier.padding(horizontal = SettingsDesign.inset)) {
                SettingsGroupColumn(group, colors, { dispatch(AndroidUiAction.OpenSetting(it)) },
                    { id, value -> dispatch(AndroidUiAction.Toggle(id, value)) },
                    surface = colors.audioProcessingSheetCard, descriptionBelowEntries = true)
            }
        }
    }
}

@Composable
private fun DiagnosticsHeading(title: String, colors: AndroidColors) {
    Text(title, Modifier.fillMaxWidth().padding(start = 16.dp, end = 16.dp, top = 16.dp, bottom = 4.dp),
        color = colors.foreground, fontSize = 15.sp, fontWeight = AndroidWeights.emphasis)
}

@Composable
private fun DiagnosticsRow(label: String, value: String, colors: AndroidColors) {
    Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 3.dp), horizontalArrangement = Arrangement.spacedBy(12.dp)) {
        Text(label, Modifier.weight(1f), color = colors.secondary, fontSize = 14.sp)
        if (value.isNotEmpty()) Text(value, color = colors.foreground, fontSize = 14.sp, fontWeight = AndroidWeights.emphasis)
    }
}

@Composable
private fun InviteSheet(
    invites: CallInvites,
    colors: AndroidColors,
    close: () -> Unit,
    dispatch: (AndroidUiAction) -> Unit,
) {
    val title = androidLabel("call.inviteButton", "メンバーを招待")
    val full = androidLabel("call.inviteFull", "通話は満員です")
    val nobody = androidLabel("call.inviteNobody", "招待できるメンバーはいません")
    val error = androidLabel("call.inviteFailed", "招待を更新できませんでした")
    ActionSheet(colors, close, skipPartial = true, containerColor = colors.audioProcessingSheetSurface) {
        LazyColumn(Modifier.fillMaxWidth(), contentPadding = PaddingValues(bottom = 16.dp)) {
            item { CallSheetTitle(title, colors, close) }
            if (invites.error) item { LabeledRow(error, null, colors) }
            items(invites.pending, key = { "pending-${it.id}" }) { option ->
                LabeledRow(androidLabel("call.calling", "${option.name}さんを呼び出し中…", "name" to option.name), null, colors) {
                    UiIconButton(UiIcon.Close, androidLabel("call.cancelInvite", "招待を取り消す", "name" to option.name),
                        colors.secondary, { dispatch(AndroidUiAction.CancelCallInvite(option.id)) }, enabled = !invites.busy)
                }
            }
            when {
                invites.slots == 0 -> item { LabeledRow(full, null, colors) }
                invites.candidates.isEmpty() -> item { LabeledRow(nobody, null, colors) }
                else -> items(invites.candidates, key = { "candidate-${it.id}" }) { option ->
                    LabeledRow(option.name, null, colors, Modifier.clickable(enabled = !invites.busy, role = Role.Button) {
                        dispatch(AndroidUiAction.InviteToCall(option.id))
                    }, leading = { UiGlyph(UiIcon.Person, colors.secondary, AndroidControlSize.inlineIcon) })
                }
            }
        }
    }
}
