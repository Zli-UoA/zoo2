package zoo.android.ui

import android.graphics.Canvas as AndroidCanvas
import android.graphics.Paint
import android.graphics.Typeface
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.requiredWidth
import androidx.compose.foundation.rememberScrollState
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.drawscope.drawIntoCanvas
import androidx.compose.ui.graphics.nativeCanvas
import androidx.compose.ui.platform.LocalDensity
import kotlin.math.ceil
import zoo.MathNode
import zoo.MathParser

internal class MathBox(
    val width: Float,
    val ascent: Float,
    val descent: Float,
    val draw: (AndroidCanvas, Float, Float) -> Unit,
) {
    val height get() = ascent + descent
}

internal fun entryMathBox(source: String, size: Float, color: Int, display: Boolean): MathBox? {
    if (source.isBlank() || source.length > 2048) return null
    val node = MathParser(source).parseOrNull() ?: return null
    return MathTypesetter(color).layout(node, size, display)
        .takeIf { it.width in 1f..32768f && it.height in 1f..4096f }
}

@Composable
internal fun EntryMath(box: MathBox, scroll: Boolean) {
    val width = with(LocalDensity.current) { ceil(box.width).toDp() }
    val scrolling = if (scroll) Modifier.horizontalScroll(rememberScrollState()).requiredWidth(width)
        else Modifier
    Canvas(Modifier.fillMaxSize().then(scrolling)) {
        drawIntoCanvas { box.draw(it.nativeCanvas, 0f, box.ascent) }
    }
}

private class MathTypesetter(private val color: Int) {
    private val rule = Paint(Paint.ANTI_ALIAS_FLAG).apply { this.color = this@MathTypesetter.color }

    private fun glyph(text: String, size: Float): MathBox {
        if (text.isEmpty()) return MathBox(0f, 0f, 0f) { _, _, _ -> }
        val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            textSize = size
            color = this@MathTypesetter.color
            typeface = Typeface.SERIF
        }
        return MathBox(paint.measureText(text), -paint.ascent(), paint.descent()) { canvas, x, y ->
            canvas.drawText(text, x, y, paint)
        }
    }

    private fun row(parts: List<MathBox>): MathBox = MathBox(
        parts.sumOf { it.width.toDouble() }.toFloat(),
        parts.maxOfOrNull { it.ascent } ?: 0f,
        parts.maxOfOrNull { it.descent } ?: 0f,
    ) { canvas, x, y ->
        var left = x
        parts.forEach { part ->
            part.draw(canvas, left, y)
            left += part.width
        }
    }

    fun layout(node: MathNode, size: Float, display: Boolean = false): MathBox = when (node) {
        is MathNode.Literal -> glyph(node.value, size)
        is MathNode.Group -> {
            val parts = mutableListOf<MathBox>()
            val text = StringBuilder()
            for (child in node.values) {
                if (child is MathNode.Literal) text.append(child.value)
                else {
                    parts += glyph(text.toString(), size)
                    text.clear()
                    parts += layout(child, size, display)
                }
            }
            parts += glyph(text.toString(), size)
            row(parts)
        }
        is MathNode.Fraction -> {
            val scale = if (display) .9f else .75f
            val top = layout(node.top, size * scale)
            val bottom = layout(node.bottom, size * scale)
            val gap = size * .12f
            val axis = -size * .25f
            val width = maxOf(top.width, bottom.width) + gap * 2
            val topBaseline = axis - gap - top.descent
            val bottomBaseline = axis + gap + bottom.ascent
            MathBox(width, top.ascent - topBaseline, bottomBaseline + bottom.descent) { canvas, x, y ->
                top.draw(canvas, x + (width - top.width) / 2, y + topBaseline)
                bottom.draw(canvas, x + (width - bottom.width) / 2, y + bottomBaseline)
                canvas.drawRect(x, y + axis, x + width, y + axis + maxOf(1f, size * .045f), rule)
            }
        }
        is MathNode.Root -> {
            val body = layout(node.value, size)
            val root = glyph("√", maxOf(size, body.height))
            val gap = size * .08f
            val ascent = maxOf(root.ascent, body.ascent + gap)
            MathBox(root.width + body.width + gap, ascent, maxOf(body.descent, root.descent)) { canvas, x, y ->
                root.draw(canvas, x, y)
                body.draw(canvas, x + root.width, y)
                val top = y - body.ascent - gap
                canvas.drawRect(x + root.width * .8f, top, x + root.width + body.width + gap, top + maxOf(1f, size * .045f), rule)
            }
        }
        is MathNode.Script -> {
            val base = layout(node.base, size, display)
            val sup = node.superscript?.let { layout(it, size * .67f) }
            val sub = node.subscript?.let { layout(it, size * .67f) }
            val up = maxOf(size * .4f, base.ascent * .55f)
            val down = maxOf(size * .25f, base.descent + (sub?.ascent ?: 0f) * .35f)
            MathBox(
                base.width + maxOf(sup?.width ?: 0f, sub?.width ?: 0f),
                maxOf(base.ascent, sup?.let { up + it.ascent } ?: 0f),
                maxOf(base.descent, sub?.let { down + it.descent } ?: 0f),
            ) { canvas, x, y ->
                base.draw(canvas, x, y)
                sup?.draw(canvas, x + base.width, y - up)
                sub?.draw(canvas, x + base.width, y + down)
            }
        }
        is MathNode.Accent -> {
            val body = layout(node.value, size)
            val accent = glyph(node.accent, size * .65f)
            val width = maxOf(body.width, accent.width)
            val up = body.ascent + accent.descent * .5f
            MathBox(width, up + accent.ascent, body.descent) { canvas, x, y ->
                body.draw(canvas, x + (width - body.width) / 2, y)
                accent.draw(canvas, x + (width - accent.width) / 2, y - up)
            }
        }
        is MathNode.Matrix -> matrix(node, size)
    }

    private fun matrix(node: MathNode.Matrix, size: Float): MathBox {
        val rows = node.rows.map { cells -> cells.map { layout(it, size) } }
        val widths = List(rows.maxOfOrNull { it.size } ?: 0) { column ->
            rows.maxOf { it.getOrNull(column)?.width ?: 0f }
        }
        val gap = size * .55f
        val ascents = rows.map { it.maxOfOrNull { cell -> cell.ascent } ?: 0f }
        val descents = rows.map { it.maxOfOrNull { cell -> cell.descent } ?: 0f }
        val height = ascents.sum() + descents.sum()
        val ascent = minOf(height, height / 2 + size * .25f)
        val left = glyph(node.brackets.first, size)
        val right = glyph(node.brackets.second, size)
        val middle = widths.sum() + gap * (widths.size - 1).coerceAtLeast(0)
        return MathBox(left.width + middle + right.width, ascent, height - ascent) { canvas, x, y ->
            // Stretch delimiters to the matrix's height while keeping their side bearings narrow.
            fun delimiter(box: MathBox, start: Float) {
                if (box.height == 0f) return
                canvas.save()
                canvas.translate(start, y - ascent)
                canvas.scale(1f, height / box.height)
                box.draw(canvas, 0f, box.ascent)
                canvas.restore()
            }
            delimiter(left, x)
            var top = y - ascent
            rows.forEachIndexed { index, cells ->
                var start = x + left.width
                cells.forEachIndexed { column, cell ->
                    cell.draw(canvas, start + (widths[column] - cell.width) / 2, top + ascents[index])
                    start += widths[column] + gap
                }
                top += ascents[index] + descents[index]
            }
            delimiter(right, x + left.width + middle)
        }
    }
}
