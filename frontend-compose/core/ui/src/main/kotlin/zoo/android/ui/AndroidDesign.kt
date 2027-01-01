package zoo.android.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

/** 画面全体の幅でナビとチャンネル一覧の配置を決める。 */
object AndroidLayout {
    val railMinWidth = 600.dp
    val expandedRailMinWidth = 840.dp
    /** レールを含めた表示幅。 */
    val listDetailMinWindowWidth = 840.dp
    val listPaneWidth = 320.dp
    val detailPaneMinWidth = 296.dp
}

internal object NavigationBarDesign {
    val minimumLabel = 10.sp
}

internal object NavigationRailDesign {
    // Material 3 1.4.0 のレール寸法と横並びの項目の余白。
    val collapsedWidth = 96.dp
    val expandedMinWidth = 156.dp
    val expandedMaxWidth = 360.dp
    const val maxWindowFraction = 0.4f
    val collapsedItemHeight = 48.dp
    val logoSize = 32.dp
    val headerInset = 8.dp
    val headerGap = 4.dp
    // 標準 Drawer 項目の余白（始端16dp、末尾24dp、アイコンと文字の間12dp）。
    val itemChromeWidth = AndroidControlSize.icon + 52.dp + headerGap * 2
    // 1.4.0 が確保する上端44dpを開閉列に使い、48dpの操作領域の残りと行間を足す。
    val contentInset = 8.dp
}

object PageHeaderDesign {
    const val motionMillis = 180
    val minHeight = 56.dp
    val inset = 16.dp
    val actionInset = 4.dp
    val badge = 26.dp
    val gap = 10.dp
    val title = 20.sp
    val minimumTitle = 16.sp
    val lineHeight = 28.sp
}

object SelectionTrackDesign {
    val swipeDistance = 56.dp
    val backEdge = 24.dp
    const val motionMillis = 180
    const val travelFraction = 0.14f
    val arrivalDistance = 4.dp
    const val arrivalDim = 0.12f
}

object ChannelListDesign {
    val inset = 12.dp
    val rowInset = 12.dp
    val gap = 8.dp
    val selectionInset = 4.dp
    val selectionShape = RoundedCornerShape(percent = 50)
    val groupCorner = 16.dp
    val groupGap = 4.dp
    val hierarchyIndent = 16.dp
    val emptyPadding = 24.dp
    const val folderMotionMillis = 180
    val threadTitleSize = 14.sp
    val replyCountSize = 12.sp
}

object PopupDesign {
    val corner = 20.dp
    val shape = RoundedCornerShape(corner)
    val sheetShape = RoundedCornerShape(topStart = corner, topEnd = corner)
    val menuShape = RoundedCornerShape(12.dp)
    val inset = 16.dp
    val gap = 12.dp
    val actionGap = 8.dp
    val titleSize = 18.sp
    val maxWidth = 480.dp
    const val widthFraction = 0.9f
    fun sheetControlBorder(colors: AndroidColors) = BorderStroke(1.dp, colors.sheetControlBoundary)
    fun border(colors: AndroidColors) = BorderStroke(1.dp, colors.inputBoundary)
    fun scrim(colors: AndroidColors) = Color.Black.copy(alpha = if (colors.dark) 0.64f else 0.40f)
}

internal object QuoteHeaderDesign {
    const val nameFraction = 0.46f
    val gap = 6.dp
    val avatar = 20.dp
    val minHeight = 28.dp
}

object ReplyDesign {
    val swipeThreshold = 64.dp
    val maxSwipe = 96.dp
    val gap = 8.dp
    val countShape = RoundedCornerShape(AndroidControlSize.compactTextCorner)
    val countMinHeight = AndroidControlSize.target - gap * 2
    val countTextSize = 15.sp
    val connectorWidth = 2.dp
    val postInset = 16.dp
    val postTop = 12.dp
    val postBottom = 4.dp
    const val maxParticipants = 3
    val participantSize = 24.dp
    val participantGap = 2.dp
    val participantInitial = 12.dp
}

object ConversationBubbleDesign {
    const val desiredHeightDp = 600
    const val adaptiveIconSizePx = 108
}

object BackMotion {
    const val openMillis = 240
    const val closeMillis = 210
    const val cancelMillis = 120
    const val travelFraction = 0.32f
    const val previewScrim = 0.24f
}

object ChannelMentionBadgeDesign {
    val background = Color(0xffc52230)
    val minimum = 20.dp
    val horizontalPadding = 5.dp
    val fontSize = 12.sp
    val lineHeight = 16.sp
}

object ImageViewerDesign {
    const val zoomMillis = 180
    const val doubleTapScale = 2f
    const val dismissFraction = 0.22f
}

object CompletionDesign {
    val postPadding = 16.dp
    val postLineHeight = 25.sp
    val panelPadding = PopupDesign.actionGap
    val avatar = 28.dp
    val maxHeight = 192.dp
}

object SettingsDesign {
    val inset = 16.dp
    val gap = 12.dp
    val actionGap = 8.dp
    val sectionGap = 24.dp
    val labelGap = 8.dp
    val segmentGap = 2.dp
    val rowHeight = 56.dp
    val categoryHeight = 64.dp
    val iconBadge = 40.dp
    val maxWidth = 680.dp
    val reorderScrollPerSecond = 720.dp
    const val reorderMaxFrameMillis = 32L
    internal const val disabledContentAlpha = 0.38f

    private val outerCorner = 24.dp
    private val innerCorner = 4.dp

    fun segmentShape(first: Boolean, last: Boolean): RoundedCornerShape {
        val top = if (first) outerCorner else innerCorner
        val bottom = if (last) outerCorner else innerCorner
        return RoundedCornerShape(topStart = top, topEnd = top, bottomStart = bottom, bottomEnd = bottom)
    }
}

internal object SettingsSwitchDesign {
    val width = 52.dp
    val height = 32.dp
    val border = 2.dp
    val thumbOutline = 1.dp
    val offRadius = 8.dp
    val onRadius = 12.dp
    const val durationMillis = 120
}

internal object ChannelPanelDesign {
    val maxWidth = 480.dp
    val outline = 1.dp
    val titleSize = 20.sp
    val summarySize = 14.sp
    const val expansionMillis = 180
}

object CompactTextActionDesign {
    val horizontalInset = 12.dp
    val surfaceInset = 4.dp
    val labelSize = 14.sp
}

object PostComposerDesign {
    val maxWidth = 640.dp
    val inset = 16.dp
    val gap = 12.dp
    val destinationGap = 6.dp
    val destinationTriggerWidth = 244.dp
    val destinationSheetHeight = 560.dp
    const val destinationFraction = 0.25f
    const val attachmentFraction = 0.36f
    val actionGap = 8.dp
    val surfaceShape = RoundedCornerShape(20.dp)
    val attachmentShape = RoundedCornerShape(16.dp)
    val attachmentControlDiameter = 28.dp
}

object ChannelConversationDesign {
    val topCorner = 28.dp
    val composerInset = 8.dp
    val toolDiameter = 40.dp
    val composerTextInset = 16.dp
    const val composerMotionMillis = 180
}

object InboxDesign {
    val rowShape = RoundedCornerShape(8.dp)
}

internal object EmojiPickerDesign {
    val selectorShape = RoundedCornerShape(14.dp)
}

object SearchDesign {
    val maxWidth = 720.dp
    val inset = 16.dp
    val gap = 8.dp
    val sectionGap = 16.dp
    val fieldHeight = 56.dp
    val fieldShape = CircleShape
    val scopeShape = RoundedCornerShape(12.dp)
    val scopeHeight = 36.dp
    val scopeInset = 8.dp
    val scopeGap = 4.dp
    val scopeText = 13.sp
    val filterHeight = 36.dp
    val filterLabelMaxWidth = 200.dp
    val filterInset = 12.dp
    val filterGap = 6.dp
    val rowVerticalInset = 8.dp
    val tileSize = 40.dp
    val tileShape = RoundedCornerShape(14.dp)
}

object OmikujiDesign {
    val headerPadding = 20.dp
    val cornerInset = 16.dp
    val cornerBadge = 40.dp
    val cornerBadgeGlyph = 22.dp
    val badge = 52.dp
    val badgeGlyph = 30.dp
    val titleSize = 20.sp
    val descriptionSize = 12.sp
    val rankSize = 40.sp
    val rankLineHeight = 48.sp
    val messageSize = 14.sp
    val messageLineHeight = 22.sp
    val wishSize = 12.sp
    val paperInset = 16.dp
    val paperPadding = 18.dp
    val paperCorner = 20.dp
    val sealSize = 44.dp
    val sealCorner = 6.dp
    val sealGlyph = 14.sp
    val sunCenterY = 132.dp
    val sunRadius = 58.dp
    val sunGlowRadius = 78.dp
    val rayInner = 70.dp
    val rayOuter = 92.dp
    val rayWidth = 2.5.dp
    val mountainTop = 96.dp
    val mountainBase = 190.dp
    val skyHeight = 200.dp
    val dotSize = 5.dp
    val dotGap = 5.dp
    val diamondSize = 4.dp
    val hankoRotation = -6f
    val borderWidth = 1.dp
    val sealBorderWidth = 2.dp
    val cornerTextSize = 10.dp
    val cornerTextLineHeight = 12.dp
    val titleLineHeight = 26.sp
    val descriptionLineHeight = 16.sp
    val headerGap = 6.dp
    val paperTop = 16.dp
    val rankRowTop = 14.dp
    val rankGap = 10.dp
    val messageTop = 14.dp
    val paperFooterTop = 18.dp
    val wishTop = 16.dp
    val wishGap = 6.dp
    val closeTop = 12.dp
    val contentBottom = 16.dp
    val rayCount = 14
    val narrowTopControlsWidth = 380.dp
    val labelTracking = 1.sp
    val rankTracking = 4.sp
    val dividerHeight = 1.dp
    val headerHorizontalInset = 48.dp
}

object CallDesign {
    val outerInset = 20.dp
    val minimizedInset = 16.dp
    val verticalInset = 16.dp
    val contentMaxWidth = 480.dp
    val sectionGap = 12.dp
    val identityGap = 8.dp
    val callerSize = 38.sp
    val callerLineHeight = 44.sp
    val statusSize = 16.sp
    val statusLineHeight = 22.sp
    val clockSize = 18.sp
    val avatarSize = 88.dp
    val avatarFrame = 152.dp
    val dockControlSize = 56.dp
    val dockItemWidth = 80.dp
    val dockInset = 8.dp
    val dockGap = 8.dp
    val dockShape = RoundedCornerShape(32.dp)
    val defaultControlShape = CircleShape
    val selectedControlShape = RoundedCornerShape(17.dp)
    val labelSize = 12.sp
    val compactHeight = 328.dp
    val compactCallerSize = 24.sp
    val compactCallerLineHeight = 30.sp
    val compactIdentityGap = 4.dp
    val clockLineHeight = 24.sp
    val incomingButtonSize = 76.dp
    val incomingIconSize = 36.dp
    val incomingLabelSize = 13.sp
    val answerFill = Color(0xff1b743d)
    val hangUpFill = Color(0xffbc3037)
}

/** ステータスの絵文字・編集シート・メンバー詳細（docs/user-status.md）。 */
object UserStatusDesign {
    /** 一覧と投稿者名の横の絵文字。名前の行の高さを変えない大きさにする。 */
    val nameEmoji = 16.dp
    val nameGap = 4.dp
    val editorEmoji = 24.dp
    val detailEmoji = 22.dp
    val detailAvatar = 56.dp
    val detailNameSize = 18.sp
    val cardCorner = 12.dp
    val cardInset = 16.dp
    val fieldCorner = 10.dp
    val noteSize = 13.sp
    /** 画像にできない絵文字（未知のコードなど、最長 100 文字）を文字で示すときの最大幅。絵文字の大きさの倍数。 */
    const val textFallbackWidth = 6
}

/** 在席のランプと本人のメニュー（docs/user-status.md の段階 2）。 */
object PresenceDesign {
    /** アバターの右下に重ねるランプ。アバターの大きさに合わせて選ぶ。 */
    fun lamp(avatar: Dp): Dp = when {
        avatar >= 48.dp -> 14.dp
        avatar >= 32.dp -> 12.dp
        else -> 10.dp
    }
    /** ランプとアバターの境目（背景色の縁）と、離席の輪の太さ。 */
    val lampEdge = 2.dp
    val awayRing = 2.dp
    val ownAvatar = 56.dp
    val ownNameSize = 18.sp
}
