package zoo.android.ui

import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import dev.snipme.highlights.Highlights
import dev.snipme.highlights.model.ColorHighlight
import dev.snipme.highlights.model.SyntaxLanguage
import dev.snipme.highlights.model.SyntaxTheme
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import kotlin.coroutines.coroutineContext

/** Use the same light and dark token colors as the Web MFM code block. */
private fun codeTheme(dark: Boolean): SyntaxTheme {
    val text = if (dark) 0xc9d1d9 else 0x24292e
    val value = if (dark) 0x79c0ff else 0x0054ad
    val comment = if (dark) 0xa3adb8 else 0x59636e
    return SyntaxTheme(
        key = if (dark) "zoo-dark" else "zoo-light",
        code = text,
        keyword = if (dark) 0xff7b72 else 0xa62635,
        string = if (dark) 0xa5d6ff else 0x032f62,
        literal = value,
        comment = comment,
        metadata = value,
        multilineComment = comment,
        punctuation = value,
        mark = text,
    )
}

private fun codeLanguage(tag: String): SyntaxLanguage? = when (tag.lowercase()) {
    "kt", "kts" -> SyntaxLanguage.KOTLIN
    "js", "jsx", "mjs", "cjs" -> SyntaxLanguage.JAVASCRIPT
    "ts", "tsx", "mts", "cts" -> SyntaxLanguage.TYPESCRIPT
    "py" -> SyntaxLanguage.PYTHON
    "rb" -> SyntaxLanguage.RUBY
    "rs" -> SyntaxLanguage.RUST
    "sh", "bash", "zsh" -> SyntaxLanguage.SHELL
    "c++", "cc", "cxx", "hpp" -> SyntaxLanguage.CPP
    "cs", "c#" -> SyntaxLanguage.CSHARP
    "pl" -> SyntaxLanguage.PERL
    "coffee" -> SyntaxLanguage.COFFEESCRIPT
    "golang" -> SyntaxLanguage.GO
    else -> SyntaxLanguage.getByName(tag)?.takeUnless { it == SyntaxLanguage.DEFAULT }
}

internal suspend fun highlightEntryCode(formatted: AnnotatedString, dark: Boolean): AnnotatedString {
    val styled = AnnotatedString.Builder(formatted)
    val theme = codeTheme(dark)
    for (block in formatted.getStringAnnotations(codeBlockTag, 0, formatted.length)) {
        coroutineContext.ensureActive()
        val length = block.end - block.start
        if (length !in 1..8192) continue
        val language = codeLanguage(block.item) ?: continue
        val code = formatted.text.substring(block.start, block.end)
        val tokens = try {
            Highlights.Builder().code(code).language(language).theme(theme).build().getHighlights()
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: RuntimeException) {
            // Keep the original code if the tokenizer rejects the input.
            continue
        }
        for (token in tokens.filterIsInstance<ColorHighlight>()) {
            val (start, end) = token.location
            if (start < 0 || end > length || start >= end || token.rgb == theme.code) continue
            styled.addStyle(SpanStyle(color = Color(token.rgb or 0xff000000.toInt())), block.start + start, block.start + end)
        }
    }
    return styled.toAnnotatedString()
}

@Composable
internal fun rememberEntryCodeHighlighting(formatted: AnnotatedString, colors: AndroidColors): AnnotatedString {
    var highlighted by remember(formatted, colors.dark) { mutableStateOf(formatted) }
    if (formatted.hasStringAnnotations(codeBlockTag, 0, formatted.length)) {
        LaunchedEffect(formatted, colors.dark) {
            highlighted = withContext(Dispatchers.Default) { highlightEntryCode(formatted, colors.dark) }
        }
    }
    return highlighted
}
