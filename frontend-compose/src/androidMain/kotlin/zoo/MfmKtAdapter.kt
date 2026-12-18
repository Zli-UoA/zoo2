package zoo

import com.github.samunohito.mfm.api.node.*
import com.github.samunohito.mfm.api.node.factory.NodeFactory
import com.github.samunohito.mfm.api.node.factory.internal.INodeFactoryContext
import com.github.samunohito.mfm.api.parser.IMfmParser
import com.github.samunohito.mfm.api.parser.IMfmParserContext
import com.github.samunohito.mfm.api.parser.inline.*

/** Adapt one source span without reserializing children, arguments, or delimiters. */
internal actual fun parseStandardMfm(source: String, body: String): Inline? {
    val parser = inlineParser(source) ?: return null
    val result = parser.find(source, 0, IMfmParserContext.Impl())
    if (!result.success || result.foundInfo.overallRange != source.indices) return null
    val context = INodeFactoryContext.Impl(maximumNestLevel = 20)
    return when (val node = NodeFactory.createNodes(source, listOf(result.foundInfo), context).singleOrNull()) {
        is MfmBold -> Inline(body, "bold")
        is MfmItalic -> Inline(body, "italic")
        is MfmStrike -> Inline(body, "strike")
        is MfmSmall -> Inline(body, "small")
        is MfmInlineCode -> Inline(node.props.code, "code")
        is MfmPlain -> Inline(body, "plain")
        is MfmMathInline -> Inline(node.props.formula, "math")
        is MfmFn -> Inline(if (source.startsWith("***")) "$[tada $body]" else source, "effect")
        is MfmLink -> Inline(body, "link", node.props.url)
        is MfmUrl -> Inline(node.props.url, "link", node.props.url, bare = true)
        is MfmEmojiCode -> Inline(":${node.props.name}:", "emoji")
        is MfmMention -> Inline(node.stringify(), "mention")
        is MfmHashtag -> Inline("#${node.props.hashtag}", "hashtag")
        else -> null
    }
}

private fun inlineParser(source: String): IMfmParser? = when {
    source.startsWith("<plain>") -> PlainTagParser
    source.startsWith("<small>") -> SmallTagParser
    source.startsWith("<b>") -> BoldTagParser
    source.startsWith("<i>") -> ItalicTagParser
    source.startsWith("<s>") -> StrikeTagParser
    source.startsWith("***") -> BigParser
    source.startsWith("**") -> BoldAstaParser
    source.startsWith("__") -> BoldUnderParser
    source.startsWith("~~") -> StrikeWaveParser
    source.startsWith('*') -> ItalicAstaParser
    source.startsWith('_') -> ItalicUnderParser
    source.startsWith('`') -> InlineCodeParser
    source.startsWith("\\(") -> MathInlineParser
    source.startsWith("$[") -> FnParser
    source.startsWith('[') || source.startsWith("?[") -> LinkParser
    source.startsWith("<http") -> UrlAltParser
    source.startsWith("http") -> UrlParser
    source.startsWith(':') -> EmojiCodeParser
    source.startsWith('@') -> MentionParser
    source.startsWith('#') -> HashtagParser
    else -> null
}
