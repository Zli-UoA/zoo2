package zoo.android.ui

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.LocalContentColor
import androidx.compose.material3.LocalTextStyle
import androidx.compose.material3.ProvideTextStyle
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import zoo.Omikuji
import zoo.OmikujiRank
import kotlin.math.cos
import kotlin.math.sin

/** 元日だけヘッダーに置く、おみくじを開き直す操作。null の日は何も置かない。 */
val LocalOmikujiAction = compositionLocalOf<(() -> Unit)?> { null }

@Composable
fun OmikujiHeaderAction(colors: AndroidColors, tint: Color = colors.foreground) {
    val open = LocalOmikujiAction.current ?: return
    UiIconButton(
        UiIcon.Star,
        androidLabel("omikuji.open", "おみくじを見る"),
        tint,
        open,
    )
}

/** 初日の出と山並みの飾り。読み上げには含めない。 */
@Composable
private fun BoxScope.SunriseBackdrop(colors: AndroidColors) {
    Canvas(Modifier.matchParentSize()) {
        val center = Offset(size.width / 2f, OmikujiDesign.sunCenterY.toPx())
        val rayInner = OmikujiDesign.rayInner.toPx()
        val rayOuter = OmikujiDesign.rayOuter.toPx()
        val rayAlpha = if (colors.dark) 0.28f else 0.45f
        val glowAlpha = if (colors.dark) 0.16f else 0.30f
        val sunAlpha = if (colors.dark) 0.32f else 0.65f
        for (index in 0 until OmikujiDesign.rayCount) {
            val angle = Math.toRadians(index * (360.0 / OmikujiDesign.rayCount))
            val start = Offset(
                center.x + sin(angle).toFloat() * rayInner,
                center.y - cos(angle).toFloat() * rayInner,
            )
            val end = Offset(
                center.x + sin(angle).toFloat() * rayOuter,
                center.y - cos(angle).toFloat() * rayOuter,
            )
            drawLine(
                colors.omikujiSun.copy(alpha = rayAlpha),
                start,
                end,
                strokeWidth = OmikujiDesign.rayWidth.toPx(),
                cap = StrokeCap.Round,
            )
        }
        drawCircle(colors.omikujiSun.copy(alpha = glowAlpha), OmikujiDesign.sunGlowRadius.toPx(), center)
        drawCircle(colors.omikujiSun.copy(alpha = sunAlpha), OmikujiDesign.sunRadius.toPx(), center)

        val skyHeight = OmikujiDesign.skyHeight.toPx()
        fun x(fraction: Float) = size.width * fraction
        fun y(fraction: Float) = skyHeight * fraction
        val backMountain = Path().apply {
            moveTo(0f, y(1f))
            lineTo(x(0.135f), y(0.66f))
            lineTo(x(0.245f), y(0.82f))
            lineTo(x(0.415f), y(0.48f))
            lineTo(x(0.575f), y(0.82f))
            lineTo(x(0.73f), y(0.64f))
            lineTo(x(0.865f), y(0.81f))
            lineTo(x(1f), y(0.61f))
            lineTo(x(1f), y(1f))
            close()
        }
        drawPath(backMountain, colors.omikujiMountain.copy(alpha = 0.25f))
        val frontMountain = Path().apply {
            moveTo(0f, y(1f))
            lineTo(x(0.115f), y(0.83f))
            lineTo(x(0.23f), y(0.91f))
            lineTo(x(0.375f), y(0.73f))
            lineTo(x(0.53f), y(0.93f))
            lineTo(x(0.675f), y(0.79f))
            lineTo(x(0.835f), y(0.92f))
            lineTo(x(1f), y(0.76f))
            lineTo(x(1f), y(1f))
            close()
        }
        drawPath(frontMountain, colors.omikujiMountain.copy(alpha = 0.40f))
    }
}

private val RoundedPaper = RoundedCornerShape(OmikujiDesign.paperCorner)
private val SealShape = RoundedCornerShape(OmikujiDesign.sealCorner)

/**
 * 元旦のおみくじ。年の運勢はユーザー ID と年から決まり、同じ年は何度開いても同じ結果になる。
 * 改行や大きな文字でも折り返して収まるよう、全体を縦にスクロールできる面にする。
 */
@Composable
fun OmikujiDialog(
    colors: AndroidColors,
    year: Int,
    rank: OmikujiRank,
    onDismiss: () -> Unit,
) {
    val title = androidLabel("omikuji.title", "${year}年 元旦おみくじ", "year" to year.toString())
    val description = androidLabel("omikuji.description", "今年の運勢を占いました。何度でも見られます。")
    val rankLabel = androidLabel("omikuji.ranks.${rank.key}", rank.label)
    val message = androidLabel("omikuji.messages.${rank.key}", rank.message)
    val wish = androidLabel("omikuji.wish", "今年もよい一年になりますように")
    val zodiac = Omikuji.zodiacEmoji(year)
    val density = LocalDensity.current
    val cornerBadgeGlyph = with(density) { OmikujiDesign.cornerBadgeGlyph.toSp() }
    val badgeGlyph = with(density) { OmikujiDesign.badgeGlyph.toSp() }
    val cornerTextSize = with(density) { OmikujiDesign.cornerTextSize.toSp() }
    val cornerTextLineHeight = with(density) { OmikujiDesign.cornerTextLineHeight.toSp() }
    ZooDialogSurface(colors, onDismiss) {
        Box(
            Modifier.fillMaxWidth().clip(PopupDesign.shape).background(colors.omikujiSky),
        ) {
            SunriseBackdrop(colors)
            Column(
                Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(bottom = OmikujiDesign.contentBottom),
                horizontalAlignment = Alignment.CenterHorizontally,
            ) {
                Box(Modifier.fillMaxWidth().padding(top = OmikujiDesign.headerPadding)) {
                    Box(
                        Modifier.align(Alignment.TopStart).padding(start = OmikujiDesign.cornerInset)
                            .size(OmikujiDesign.cornerBadge)
                            .clip(CircleShape)
                            .background(colors.omikujiPaper.copy(alpha = 0.9f)),
                        contentAlignment = Alignment.Center,
                    ) {
                        Text(
                            zodiac,
                            fontSize = cornerBadgeGlyph,
                            modifier = Modifier.clearAndSetSemantics {},
                        )
                    }
                    Box(
                        Modifier.align(Alignment.TopEnd).padding(end = OmikujiDesign.cornerInset)
                            .rotate(OmikujiDesign.hankoRotation)
                            .size(OmikujiDesign.cornerBadge)
                            .clip(SealShape)
                            .background(colors.omikujiPaper.copy(alpha = 0.9f))
                            .border(OmikujiDesign.sealBorderWidth, colors.omikujiVermilion, SealShape)
                            .clearAndSetSemantics {},
                        contentAlignment = Alignment.Center,
                    ) {
                        Column(horizontalAlignment = Alignment.CenterHorizontally) {
                            Text("元", color = colors.omikujiVermilion, fontSize = cornerTextSize, lineHeight = cornerTextLineHeight, fontWeight = FontWeight.Bold)
                            Text("旦", color = colors.omikujiVermilion, fontSize = cornerTextSize, lineHeight = cornerTextLineHeight, fontWeight = FontWeight.Bold)
                        }
                    }
                    Column(
                        Modifier.fillMaxWidth().padding(horizontal = OmikujiDesign.headerHorizontalInset),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(OmikujiDesign.headerGap),
                    ) {
                        Box(
                            Modifier.size(OmikujiDesign.badge).clip(CircleShape)
                                .background(colors.omikujiPaper.copy(alpha = 0.9f)),
                            contentAlignment = Alignment.Center,
                        ) {
                            Text(
                                "🎍",
                                fontSize = badgeGlyph,
                                modifier = Modifier.clearAndSetSemantics {},
                            )
                        }
                        Box(Modifier.semantics { heading() }) {
                            ProvideTextStyle(
                                LocalTextStyle.current.copy(
                                    fontSize = OmikujiDesign.titleSize,
                                    lineHeight = OmikujiDesign.titleLineHeight,
                                    fontWeight = AndroidWeights.emphasis,
                                ),
                            ) {
                                Text(title, color = colors.foreground, textAlign = TextAlign.Center)
                            }
                        }
                        CompositionLocalProvider(LocalContentColor provides colors.foreground.copy(alpha = 0.85f)) {
                            ProvideTextStyle(
                                LocalTextStyle.current.copy(
                                    fontSize = OmikujiDesign.descriptionSize,
                                    lineHeight = OmikujiDesign.descriptionLineHeight,
                                    fontWeight = AndroidWeights.body,
                                ),
                            ) {
                                Text(description, textAlign = TextAlign.Center)
                            }
                        }
                    }
                }

                Column(
                    Modifier.padding(top = OmikujiDesign.paperTop, start = OmikujiDesign.paperInset, end = OmikujiDesign.paperInset)
                        .fillMaxWidth()
                        .clip(RoundedPaper)
                        .background(colors.omikujiPaper)
                        .border(OmikujiDesign.borderWidth, colors.omikujiVermilion.copy(alpha = 0.20f), RoundedPaper)
                        .padding(OmikujiDesign.paperPadding),
                ) {
                    Row(Modifier.fillMaxWidth().clearAndSetSemantics {}, verticalAlignment = Alignment.CenterVertically) {
                        Text(
                            "御神籤",
                            color = colors.omikujiVermilion,
                            fontSize = cornerTextSize,
                            fontWeight = FontWeight.Bold,
                            letterSpacing = OmikujiDesign.labelTracking,
                        )
                        Box(Modifier.weight(1f))
                        Text(
                            "$zodiac  $year",
                            color = colors.omikujiPaperForeground.copy(alpha = 0.75f),
                            fontSize = cornerTextSize,
                        )
                    }
                    Row(
                        Modifier.fillMaxWidth().padding(top = OmikujiDesign.rankRowTop),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(OmikujiDesign.rankGap),
                    ) {
                        Box(Modifier.weight(1f).height(OmikujiDesign.dividerHeight).background(colors.omikujiVermilion.copy(alpha = 0.25f)))
                        Text(
                            rankLabel,
                            color = colors.omikujiVermilion,
                            fontSize = OmikujiDesign.rankSize,
                            lineHeight = OmikujiDesign.rankLineHeight,
                            fontWeight = FontWeight.Black,
                            textAlign = TextAlign.Center,
                            letterSpacing = OmikujiDesign.rankTracking,
                        )
                        Box(Modifier.weight(1f).height(OmikujiDesign.dividerHeight).background(colors.omikujiVermilion.copy(alpha = 0.25f)))
                    }
                    Text(
                        message,
                        modifier = Modifier.fillMaxWidth().padding(top = OmikujiDesign.messageTop),
                        color = colors.omikujiPaperForeground.copy(alpha = 0.85f),
                        fontSize = OmikujiDesign.messageSize,
                        lineHeight = OmikujiDesign.messageLineHeight,
                        textAlign = TextAlign.Center,
                    )
                    Row(
                        Modifier.fillMaxWidth().padding(top = OmikujiDesign.paperFooterTop),
                        verticalAlignment = Alignment.Bottom,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Row(
                            Modifier.clearAndSetSemantics {},
                            horizontalArrangement = Arrangement.spacedBy(OmikujiDesign.dotGap),
                        ) {
                            repeat(3) {
                                Box(
                                    Modifier.size(OmikujiDesign.dotSize).clip(CircleShape)
                                        .background(colors.omikujiVermilion.copy(alpha = 0.35f)),
                                )
                            }
                        }
                        Box(
                            Modifier.size(OmikujiDesign.sealSize).rotate(OmikujiDesign.hankoRotation)
                                .border(
                                    OmikujiDesign.sealBorderWidth,
                                    colors.omikujiVermilion.copy(alpha = 0.85f),
                                    SealShape,
                                ).clearAndSetSemantics {},
                            contentAlignment = Alignment.Center,
                        ) {
                            Text("福", color = colors.omikujiVermilion, fontSize = OmikujiDesign.sealGlyph, fontWeight = FontWeight.Bold)
                        }
                    }
                }

                Row(
                    Modifier.padding(top = OmikujiDesign.wishTop, start = OmikujiDesign.paperInset, end = OmikujiDesign.paperInset),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(OmikujiDesign.wishGap),
                ) {
                    val diamond = Modifier.size(OmikujiDesign.diamondSize).rotate(45f)
                        .background(colors.omikujiVermilion.copy(alpha = 0.7f))
                    Box(diamond)
                    Text(wish, color = colors.foreground.copy(alpha = 0.75f), fontSize = OmikujiDesign.wishSize)
                    Box(diamond)
                }
                TextAction(
                    androidLabel("common.close", "閉じる"),
                    colors,
                    style = TextActionStyle.Primary,
                    modifier = Modifier.padding(top = OmikujiDesign.closeTop),
                    click = onDismiss,
                )
            }
        }
    }
}
