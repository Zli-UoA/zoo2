package zoo.android.ui

import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.updateTransition
import androidx.compose.animation.core.tween
import androidx.compose.ui.util.lerp
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.OffsetMapping
import androidx.compose.ui.text.input.TransformedText
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import zoo.ComposerHighlight
import zoo.ComposerHighlightKind
import zoo.composerHighlights
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.relocation.BringIntoViewRequester
import androidx.compose.foundation.relocation.bringIntoViewRequester
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.material3.FilledTonalIconButton
import androidx.compose.material3.FilledIconButton
import androidx.compose.material3.IconButtonDefaults
import androidx.compose.material3.LocalContentColor
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.LocalTextStyle
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.TransformOrigin
import androidx.compose.ui.graphics.drawscope.clipRect
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.isCtrlPressed
import androidx.compose.ui.input.key.isMetaPressed
import androidx.compose.ui.input.key.isShiftPressed
import androidx.compose.ui.input.key.isAltPressed
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.hideFromAccessibility
import androidx.compose.ui.input.key.type
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.layout.Measurable
import androidx.compose.ui.layout.Placeable
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.toggleableState
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.text.Collator
import java.util.Locale
import zoo.ComposerFormat
import zoo.applyComposerFormat
import zoo.codePointCount
import zoo.text

/** 一覧は送信だけを監視し、本文と選択範囲は入力欄で読む。 */
interface TimelineInput {
    val lastSend: String?
    fun current(): InputState
}

data class InputState(val text: String = "", val expanded: Boolean = false, val canSend: Boolean = true, val hasAttachments: Boolean = false, val mentionCandidates: MentionCandidates? = null,
    val selection: TextRange? = null, val files: List<Pair<String, String>> = emptyList(), val live: Boolean = false, val focusRequest: Int = 0,
    /** 暗号化チャンネルの送信画面の表示（増えた配布先と、鍵を配れない相手。#565）。何もなければ空。 */
    val notices: List<String> = emptyList(),
    override val lastSend: String? = null,
    /** 「○○が入力中…」。誰も入力していなければ null。 */
    val typing: String? = null,
    /** センシティブにした添付の ID。添付ごとに指定できない場面（暗号化チャンネルなど）では null。 */
    val sensitiveFiles: Set<String>? = null,
    /** NSFW チャンネルなど、チャンネルの設定で全添付がセンシティブになり、添付ごとに解除できないとき true。 */
    val sensitiveLocked: Boolean = false,
    val thumbnails: Map<String, androidx.compose.ui.graphics.ImageBitmap> = emptyMap(),
    val failedFiles: Set<String> = emptySet(),
    val characterLimit: Int = 40_000,
    val draftKey: String? = null,
    /** 投稿の下書きごとに端末ファイルと写真を受け取れる場合だけ有効にする。 */
    val postAttachmentsAvailable: Boolean = false,
    /** 通知を作るチャンネル投稿と返信だけで選択する。 */
    val allowWarmMentions: Boolean = true,
) : TimelineInput {
    override fun current() = this
}

class MentionCandidates(
    val users: List<zoo.Row>,
    val memberIds: Set<String>,
    val broadcast: Boolean = true,
    val avatar: (zoo.Row) -> String? = { it.text("avatar_url").ifBlank { null } },
)

@Composable
internal fun warmMentionLabel(): String {
    val warm = androidLabel("mentions.warm", "温かいメンション")
    val hint = androidLabel("mentions.warmHint", "Zoo 内だけに通知")
    return "$warm · $hint"
}

private val completionDispatcher = Dispatchers.Default.limitedParallelism(1)

@Composable
internal fun composerCompletion(
    field: TextFieldValue, focused: Boolean, candidates: MentionCandidates?, visible: Boolean,
    allowWarmMentions: Boolean,
    change: (TextFieldValue) -> Unit,
): ComposerCompletion {
    var dismissed by remember(field.text, field.selection, focused) { mutableStateOf(false) }
    val range = remember(field.text, field.selection, focused, dismissed) {
        if (!focused || dismissed || !field.selection.collapsed || field.text.none { it == '@' || it == '#' }) null
        else zoo.completionAt(field.text, field.selection.end)?.takeIf { it.kind == "mention" || it.kind == "channel" }
    } ?: return ComposerCompletion()
    val channel = range.kind == "channel"
    val hashtags = if (channel) LocalChannelHashtags.current ?: return ComposerCompletion() else null
    if (!channel && candidates == null) return ComposerCompletion()
    val locale = if (channel) {
        val locales = LocalTextStyle.current.localeList
        if (locales == null || locales.isEmpty()) LocalConfiguration.current.locales[0]
        else Locale.forLanguageTag(locales[0].toLanguageTag())
    } else null
    // 候補の種類・閲覧範囲が変わったら、前の検索結果は表示しない。
    val options = key(candidates, hashtags, locale) {
        val results by produceState(emptyList<zoo.CompletionOption>(), range.query) {
            value = withContext(completionDispatcher) {
                zoo.completionOptions(range, candidates?.users.orEmpty(), candidates?.memberIds.orEmpty(),
                    hashtagNames = hashtags?.ids?.keys.orEmpty(),
                    channelOrder = if (locale == null) naturalOrder<String>() else Comparator<String>(Collator.getInstance(locale)::compare),
                    broadcast = candidates?.broadcast == true, avatar = candidates?.avatar ?: { null })
            }
        }
        remember(results, range.query) {
            if (channel) results.filter { zoo.normalizeQuery(it.name).contains(range.query) }
            else zoo.filterMentionOptions(results, range.query)
        }
    }
    // 上下キーを押すまでは選択色を付けず、Enter・Tab では先頭を確定する。
    var selectedOption by remember(field.text, field.selection) { mutableStateOf<Int?>(null) }
    val activeOption = selectedOption?.coerceAtMost(options.lastIndex.coerceAtLeast(0))
    val pick: (zoo.CompletionOption, Boolean) -> Unit = { option, warm ->
        val (text, caret) = zoo.insertCompletion(field.text, range, option.name, warm)
        change(TextFieldValue(text, TextRange(caret)))
    }
    val keys = Modifier.onPreviewKeyEvent { event ->
        val option = options.getOrNull(activeOption ?: 0)
        if (event.type != KeyEventType.KeyDown || field.composition != null || options.isEmpty() || !visible ||
            event.isCtrlPressed || event.isMetaPressed || event.isShiftPressed
        ) {
            false
        } else if (event.isAltPressed) {
            if (event.key == Key.Enter && allowWarmMentions && option?.canWarm == true) {
                pick(option, true)
                true
            } else false
        } else when (event.key) {
            Key.DirectionUp, Key.DirectionDown -> {
                val down = event.key == Key.DirectionDown
                selectedOption = when {
                    activeOption == null -> if (down) 0 else options.lastIndex
                    down -> (activeOption + 1) % options.size
                    else -> (activeOption + options.lastIndex) % options.size
                }
                true
            }
            Key.Enter, Key.Tab -> {
                pick(options[activeOption ?: 0], false)
                true
            }
            Key.Escape -> {
                dismissed = true
                true
            }
            else -> false
        }
    }
    return ComposerCompletion(keys, options, activeOption, channel, allowWarmMentions, pick)
}

internal class ComposerCompletion(
    val keys: Modifier = Modifier,
    private val options: List<zoo.CompletionOption> = emptyList(),
    private val activeOption: Int? = null,
    private val channel: Boolean = false,
    private val allowWarmMentions: Boolean = false,
    private val pick: (zoo.CompletionOption, Boolean) -> Unit = { _, _ -> },
) {
    @Composable
    fun Panel(colors: AndroidColors, suggestionsVisible: Boolean = true) {
        if (options.isNotEmpty()) {
            Column(
                Modifier.fillMaxWidth().testTag("completion-tray")
                    .heightIn(max = CompletionDesign.maxHeight)
                    .clip(PopupDesign.sheetShape).background(colors.sheetSurface)
                    .border(PopupDesign.border(colors), PopupDesign.sheetShape)
                    .padding(CompletionDesign.panelPadding)
                    .semantics { if (!suggestionsVisible) hideFromAccessibility() }
                    .verticalScroll(rememberScrollState()),
            ) {
                val warm = warmMentionLabel()
                if (allowWarmMentions && options.any { it.canWarm }) {
                    Row(Modifier.fillMaxWidth().padding(horizontal = CompletionDesign.rowInset),
                        horizontalArrangement = Arrangement.spacedBy(CompletionDesign.rowGap, Alignment.End),
                        verticalAlignment = Alignment.CenterVertically) {
                        Text(warm, Modifier.weight(1f, fill = false), color = colors.secondary,
                            fontSize = CompletionDesign.hintSize)
                        UiGlyph(UiIcon.BellOff, colors.secondary, AndroidControlSize.inlineIcon)
                    }
                }
                options.forEachIndexed { index, option ->
                    val bringIntoView = remember { BringIntoViewRequester() }
                    if (index == (activeOption ?: 0)) {
                        LaunchedEffect(activeOption) { bringIntoView.bringIntoView() }
                    }
                    Row(
                        Modifier.fillMaxWidth().heightIn(min = AndroidControlSize.target)
                            .bringIntoViewRequester(bringIntoView)
                            .clip(CompletionDesign.rowShape)
                            .background(if (index == activeOption) colors.suggestionSelected else Color.Transparent)
                            .semantics { selected = index == activeOption }
                            .clickable(enabled = suggestionsVisible) { pick(option, false) }
                            .padding(start = CompletionDesign.rowInset),
                        horizontalArrangement = Arrangement.spacedBy(CompletionDesign.rowGap),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        if (!channel) {
                            when (option.name) {
                                "channel", "here" -> UiGlyph(if (option.name == "channel") UiIcon.Groups else UiIcon.Bell,
                                    colors.secondary, CompletionDesign.avatar)
                                else -> TimelineAvatar(option.label, option.avatarUrl, colors, CompletionDesign.avatar)
                            }
                        }
                        Row(Modifier.weight(1f), horizontalArrangement = Arrangement.spacedBy(CompletionDesign.rowGap)) {
                            Text((if (channel) "#" else "@") + option.name,
                                color = colors.foreground, fontSize = CompletionDesign.labelSize, fontFamily = FontFamily.Monospace,
                                maxLines = 1, overflow = TextOverflow.Ellipsis)
                            if (option.label.isNotBlank() && option.label.removePrefix("@") != option.name) {
                                Text(option.label, Modifier.weight(1f), color = colors.secondary,
                                    fontSize = CompletionDesign.labelSize, maxLines = 1, overflow = TextOverflow.Ellipsis)
                            }
                        }
                        if (allowWarmMentions && option.canWarm) {
                            UiIconButton(UiIcon.BellOff, "@${option.name} $warm", colors.foreground,
                                { pick(option, true) }, enabled = suggestionsVisible)
                        }
                    }
                }
            }
        }
    }
}

enum class InputTool { Attach, Photos, Emoji, Send }

/** 書式ツールバーの開閉。端末に保存する所有者（MainActivity）から渡す。無ければ画面内だけで持つ。 */
class ComposerFormatToolbarState(val open: Boolean, val setOpen: (Boolean) -> Unit)

val LocalComposerFormatToolbar = staticCompositionLocalOf<ComposerFormatToolbarState?> { null }

private fun ComposerFormat.icon() = when (this) {
    ComposerFormat.Bold -> UiIcon.FormatBold
    ComposerFormat.Italic -> UiIcon.FormatItalic
    ComposerFormat.Strike -> UiIcon.FormatStrike
    ComposerFormat.Link -> UiIcon.FormatLink
    ComposerFormat.Quote -> UiIcon.FormatQuote
    ComposerFormat.InlineCode -> UiIcon.FormatCode
    ComposerFormat.CodeBlock -> UiIcon.FormatCodeBlock
}

@Composable
fun ConversationInput(
    input: TimelineInput,
    colors: AndroidColors,
    textChanged: (String) -> Unit,
    onTool: (InputTool) -> Unit,
    modifier: Modifier = Modifier,
    onSelection: (TextRange) -> Unit = {},
    onRetryFile: (String) -> Unit = {},
    onRemoveFile: (String) -> Unit = {},
    onToggleFileSensitive: (String) -> Unit = {},
    channelComposer: Boolean = false,
    composerHint: String? = null,
    postReply: Boolean = false,
    reducedMotion: Boolean = false,
) {
    val state = input.current()
    val conversationStyle = channelComposer || postReply
    var fieldValue by remember(state.draftKey) { mutableStateOf(TextFieldValue(state.text, state.selection ?: TextRange(state.text.length))) }
    val value = if (fieldValue.text == state.text && (state.selection == null || fieldValue.selection == state.selection)) {
        fieldValue
    } else TextFieldValue(state.text, state.selection ?: TextRange(state.text.length))
    val focusRequester = remember { FocusRequester() }
    val interactive = LocalPageInteractive.current
    var focused by remember { mutableStateOf(false) }
    val editor = rememberConversationEditor(state, conversationStyle, interactive, focusRequester, value, focused)
    val waiting = editor.waiting
    val separateSend = conversationStyle && !state.live
    val canAttach = separateSend && (channelComposer || state.postAttachmentsAvailable)
    val sendWithDraft = separateSend && state.text.isNotBlank()
    val expansion = if (conversationStyle && !reducedMotion) {
        val transition = updateTransition(waiting, label = "Conversation composer")
        transition.animateFloat(transitionSpec = { tween(ChannelConversationDesign.composerMotionMillis) },
            label = "Composer expansion") { if (it) 0f else 1f }
    } else null
    var suggestionsVisible by remember { mutableStateOf(false) }
    // 旧画面から復元した下書きでも、会話は本文を残して通常の高さで開く。
    val full = state.expanded && !conversationStyle
    val editing = full || focused || state.text.isNotEmpty()
    val showTools = conversationStyle || editing
    val persistedToolbar = LocalComposerFormatToolbar.current
    var localToolbarOpen by remember { mutableStateOf(false) }
    val toolbarOpen = persistedToolbar?.open ?: localToolbarOpen
    val setToolbarOpen = persistedToolbar?.setOpen ?: { localToolbarOpen = it }
    val toolbarVisible = toolbarOpen && showTools && !state.live && !waiting
    // AndroidShell と一覧がシステムバーと IME の領域を確保する。ここでは入力面の外の余白だけを足す。
    val edge = ChannelConversationDesign.composerInset
    val surfaceInset = if (conversationStyle) Modifier.padding(start = edge, end = edge, bottom = edge) else Modifier
    val surface = if (conversationStyle) Modifier.background(colors.inputSurface, MaterialTheme.shapes.extraLarge)
        else Modifier.background(colors.inputSurface)
    Box(modifier.fillMaxWidth().then(surfaceInset), contentAlignment = Alignment.BottomCenter) {
        val change: (TextFieldValue) -> Unit = {
            fieldValue = it
            if (it.text != state.text) textChanged(it.text)
            if (state.selection != it.selection) onSelection(it.selection)
        }
        val completion = composerCompletion(value, focused, state.mentionCandidates, suggestionsVisible, state.allowWarmMentions, change)
        val field: @Composable (Modifier) -> Unit = { placement ->
            if (editor.waiting) {
                Box(placement.heightIn(min = AndroidControlSize.target).clip(CircleShape)
                    .startConversationEditing(editor, value, interactive, focusRequester, change)
                    .padding(horizontal = ChannelConversationDesign.composerTextInset, vertical = 8.dp),
                    contentAlignment = Alignment.CenterStart) {
                    Text(state.text.ifEmpty { composerHint ?: androidLabel("messages.compose", "メッセージを送信") },
                        // 下書きの読み上げと選択は入力操作を持つ外側で一度だけ提供する。
                        modifier = if (state.text.isEmpty()) Modifier else Modifier.clearAndSetSemantics {},
                        color = if (state.text.isEmpty()) colors.inputHint else colors.inputText,
                        fontSize = entryTextSize, lineHeight = entryLineHeight,
                        maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
            } else BasicTextField(
                enabled = interactive,
                value = value,
                onValueChange = change,
                modifier = placement.then(editor.focusOnPlacement).focusRequester(focusRequester).onFocusChanged { focused = it.isFocused }
                    .then(completion.keys)
                    .then(if (conversationStyle) Modifier.heightIn(min = AndroidControlSize.target) else Modifier)
                    .padding(horizontal = if (conversationStyle) ChannelConversationDesign.composerTextInset else 12.dp, vertical = 8.dp),
                textStyle = LocalTextStyle.current.copy(color = colors.inputText, fontSize = entryTextSize, lineHeight = entryLineHeight),
                cursorBrush = SolidColor(colors.inputText),
                visualTransformation = remember(colors) { ComposerHighlightTransformation(colors) },
                minLines = 1,
                maxLines = if (full) Int.MAX_VALUE else if (showTools) 6 else 1,
                decorationBox = { inner ->
                    Box(contentAlignment = if (full) Alignment.TopStart else Alignment.CenterStart) {
                        if (state.text.isEmpty()) Text(
                            if (state.live) androidLabel("android.composer.liveHint", "入力中の内容を参加者に共有")
                            else composerHint ?: androidLabel("messages.compose", "メッセージを送信"),
                            color = colors.inputHint, fontSize = 16.sp,
                            maxLines = if (conversationStyle && !editing) 1 else Int.MAX_VALUE,
                            overflow = TextOverflow.Ellipsis,
                        )
                        inner()
                    }
                },
            )
        }
        Layout(
            modifier = Modifier.fillMaxWidth().then(if (full) Modifier.fillMaxHeight() else Modifier),
            contents = listOf(
                { Spacer(Modifier.testTag("composer-surface").then(surface)) },
                {
                    if (state.notices.isNotEmpty() || state.typing != null) Column(Modifier.fillMaxWidth()) {
                        if (state.notices.isNotEmpty()) {
                            Column(Modifier.fillMaxWidth().testTag("encryption-recipients").verticalScroll(rememberScrollState()).padding(horizontal = 16.dp, vertical = 8.dp)
                                .semantics(mergeDescendants = true) { liveRegion = LiveRegionMode.Polite },
                                verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                state.notices.forEach { Text(it, color = colors.inputHint, fontSize = 12.sp) }
                            }
                        }
                        state.typing?.let { typing ->
                            Text(typing, Modifier.fillMaxWidth().testTag("typing-indicator")
                                .padding(horizontal = 16.dp).padding(top = 6.dp)
                                .semantics { liveRegion = LiveRegionMode.Polite },
                                color = colors.inputHint, fontSize = 12.sp, maxLines = 1,
                                overflow = androidx.compose.ui.text.style.TextOverflow.Ellipsis)
                        }
                    }
                },
                {
                    completion.Panel(colors, suggestionsVisible)
                },
                {
                    // 展開後の幅で組んだ長い本文が、移動中に右端の送信へ重ならないようにする。
                    val revealText = if (waiting || expansion == null) Modifier else Modifier.drawWithContent {
                        val reserved = (if (canAttach && !toolbarVisible) 1 else 0) + (if (sendWithDraft) 1 else 0)
                        val hidden = reserved * (AndroidControlSize.target + AndroidControlSize.inputEdgeInset).toPx() *
                            (1f - expansion.value)
                        if (hidden == 0f) drawContent()
                        else if (layoutDirection == LayoutDirection.Ltr) {
                            clipRect(right = size.width - hidden) { this@drawWithContent.drawContent() }
                        } else clipRect(left = hidden) { this@drawWithContent.drawContent() }
                    }
                    Row(
                        Modifier.fillMaxWidth().then(revealText)
                            .padding(horizontal = if (showTools) 0.dp else AndroidControlSize.inputEdgeInset),
                        verticalAlignment = if (full) Alignment.Top else Alignment.CenterVertically,
                    ) {
                        if (!showTools && !state.live) UiIconButton(UiIcon.Attach, androidLabel("android.composer.attach", "添付"), colors.inputText, { onTool(InputTool.Attach) })
                        field(Modifier.weight(1f).then(if (full) Modifier.fillMaxHeight() else Modifier))
                        if (!showTools) SendAction(state, colors, onTool)
                    }
                },
                {
                    if (!waiting) Column(Modifier.fillMaxWidth().padding(bottom = AndroidControlSize.inputEdgeInset)) {
                        CharacterCount(state.text, state.characterLimit, colors)
                        if (state.files.isNotEmpty()) {
                            Row(Modifier.fillMaxWidth().padding(horizontal = 12.dp)
                                .horizontalScroll(rememberScrollState()),
                                horizontalArrangement = Arrangement.spacedBy(if (state.sensitiveFiles != null) 20.dp else 8.dp)) {
                                state.files.forEach { (id, name) ->
                                    // 目のボタンはサムネイルの左に置き、添付どうしの間を広げて、どの添付の指定か分かるようにする。
                                    Row(verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(2.dp)) {
                                        state.sensitiveFiles?.let { sensitive ->
                                            val hidden = id in sensitive
                                            // 読み上げは「添付名: センシティブ」と、スイッチのオン・オフ（言語は翻訳辞書に従う）。
                                            UiIconButton(if (hidden) UiIcon.EyeOff else UiIcon.Eye,
                                                "$name: ${androidLabel("attachments.sensitiveShort", "センシティブ")}",
                                                if (hidden) colors.foreground else colors.inputHint, { onToggleFileSensitive(id) },
                                                enabled = !state.sensitiveLocked,
                                                modifier = Modifier.testTag("file-sensitive").semantics {
                                                    toggleableState = androidx.compose.ui.state.ToggleableState(hidden)
                                                    role = androidx.compose.ui.semantics.Role.Switch
                                                })
                                        }
                                        DraftAttachment(name, id in state.failedFiles, colors, { onRetryFile(id) }, { onRemoveFile(id) }) { modifier ->
                                            val bitmap = state.thumbnails[id]
                                            if (bitmap != null) androidx.compose.foundation.Image(bitmap, name, modifier,
                                                contentScale = androidx.compose.ui.layout.ContentScale.Crop)
                                            else Column(modifier.padding(6.dp), verticalArrangement = Arrangement.Bottom) {
                                                UiGlyph(UiIcon.Document, colors.secondary, iconSize = 20.dp)
                                                Text(name, color = colors.inputText, fontSize = 12.sp, maxLines = 1,
                                                    overflow = androidx.compose.ui.text.style.TextOverflow.Ellipsis)
                                            }
                                        }
                                    }
                                }
                            }
                        }
                        if (showTools) {
                            Row(
                                Modifier.fillMaxWidth().padding(horizontal = AndroidControlSize.inputEdgeInset),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                if (conversationStyle && !state.live) {
                                    val leading = if (canAttach && !toolbarVisible) AndroidControlSize.target else 0.dp
                                    Box(Modifier.weight(1f).padding(start = leading, end = AndroidControlSize.target)) {
                                        ComposerToolGroup(colors, value, change, toolbarVisible, setToolbarOpen,
                                            focusRequester, onTool, files = false, photos = canAttach, channel = true)
                                    }
                                } else if (toolbarVisible) {
                                    ComposerButton(UiIcon.Close, androidLabel("composer.hideFormatting", "書式設定を閉じる"),
                                        colors, Modifier.testTag("format-close"), active = true, channel = false) {
                                        setToolbarOpen(false)
                                        focusRequester.requestFocus()
                                    }
                                    ComposerFormatRow(colors, enabled = value.composition == null, Modifier.weight(1f)) { format ->
                                        val edit = applyComposerFormat(value.text, value.selection, format)
                                        change(TextFieldValue(edit.text, edit.selection))
                                        focusRequester.requestFocus()
                                    }
                                } else {
                                    Row(Modifier.weight(1f).horizontalScroll(rememberScrollState()),
                                        verticalAlignment = Alignment.CenterVertically) {
                                        if (!state.live) {
                                            UiIconButton(UiIcon.Attach, androidLabel("android.composer.attach", "添付"), colors.inputText,
                                                { onTool(InputTool.Attach) })
                                            ComposerButton(UiIcon.Format, androidLabel("composer.showFormatting", "書式設定を表示する"),
                                                colors, Modifier.testTag("format-toggle"), channel = false) {
                                                setToolbarOpen(true)
                                                focusRequester.requestFocus()
                                            }
                                            ComposerButton(UiIcon.Emoji, androidLabel("reactions.tabEmoji", "絵文字"), colors,
                                                enabled = value.composition == null, channel = false) { onTool(InputTool.Emoji) }
                                        }
                                    }
                                }
                                if (!separateSend) SendAction(state, colors, onTool, conversationStyle)
                            }
                        }
                    }
                },
                {
                    // 待機中も編集中も同じボタンを左端に置き、フォーカスと読み上げを一つに保つ。
                    if (canAttach && !toolbarVisible) {
                        ComposerButton(UiIcon.Add, androidLabel("attachments.add", "ファイルを添付"), colors) {
                            onTool(InputTool.Attach)
                        }
                    }
                },
                {
                    if (separateSend && (!waiting || sendWithDraft)) {
                        SendAction(state, colors, onTool, channelComposer = true)
                    }
                },
            ),
        ) { slots, constraints ->
            val (surfaceSlot, noticesSlot, suggestionsSlot, editorSlot, controlsSlot) = slots
            val attachSlot = slots[5]
            val sendSlot = slots[6]
            val available = constraints.copy(minWidth = 0, minHeight = 0)
            fun List<Measurable>.measureWithin(height: Int, fill: Boolean = false) =
                singleOrNull()?.measure(available.copy(minHeight = if (fill) height else 0, maxHeight = height))
            fun spaceAfter(height: Int, used: Int) =
                if (height == Constraints.Infinity) height else (height - used).coerceAtLeast(0)

            val attach = attachSlot.measureWithin(available.maxHeight)
            val send = sendSlot.measureWithin(available.maxHeight)
            val inset = AndroidControlSize.inputEdgeInset.roundToPx()
            val leading = if (attach == null) 0 else attach.width + inset
            val trailing = if (send == null || !sendWithDraft) 0 else send.width + inset
            val controls = controlsSlot.measureWithin(available.maxHeight)
            var remaining = spaceAfter(available.maxHeight, controls?.height ?: 0)
            // Keep room for the editor even when recipient warnings take multiple lines.
            val editorMinimum = (23.sp.roundToPx() + 16.dp.roundToPx()).coerceAtLeast(AndroidControlSize.target.roundToPx())
            val notices = noticesSlot.measureWithin(
                if (remaining == Constraints.Infinity) 192.dp.roundToPx() else spaceAfter(remaining, editorMinimum)
            )
            remaining = spaceAfter(remaining, notices?.height ?: 0)
            val minimumSuggestionHeight = AndroidControlSize.target.roundToPx() + 2 * CompletionDesign.panelPadding.roundToPx()
            fun measureSuggestions(height: Int) = if (height >= minimumSuggestionHeight)
                suggestionsSlot.measureWithin(minOf(height, CompletionDesign.maxHeight.roundToPx())) else null

            val suggestions: Placeable?
            val editor: Placeable?
            if (full) {
                suggestions = measureSuggestions(spaceAfter(remaining, editorMinimum))
                editor = editorSlot.measureWithin(spaceAfter(remaining, suggestions?.height ?: 0), fill = true)
            } else {
                val reserved = if (waiting) leading + trailing else 0
                editor = editorSlot.single().measure(available.copy(
                    maxWidth = (available.maxWidth - reserved).coerceAtLeast(0), maxHeight = remaining))
                suggestions = measureSuggestions(spaceAfter(remaining, editor.height))
            }
            suggestionsVisible = suggestions != null

            val editorHeight = editor?.height ?: 0
            val compactHeight = maxOf(editorHeight, AndroidControlSize.target.roundToPx() + 2 * inset)
            val rowHeight = controls?.height ?: (AndroidControlSize.target.roundToPx() + inset)
            val expandedHeight = editorHeight + rowHeight
            val contentHeight = if (waiting) compactHeight else expandedHeight
            val usedHeight = (suggestions?.height ?: 0) + (notices?.height ?: 0) + contentHeight
            val layoutHeight = usedHeight.coerceIn(constraints.minHeight, constraints.maxHeight)
            // トレイの上角から入力面の色がのぞかないよう、背景はトレイの下端から描く。
            val inputTop = suggestions?.height ?: 0
            val surface = surfaceSlot.single().measure(Constraints.fixed(constraints.maxWidth, layoutHeight - inputTop))
            layout(constraints.maxWidth, layoutHeight) {
                // 親の一覧と本文は目的の大きさで一度だけ測る。途中の値を読むのは配置と描画だけ。
                val progress = expansion?.value ?: if (waiting) 0f else 1f
                val offset = contentHeight - lerp(compactHeight, expandedHeight, progress)
                if (offset == 0 || surface.height == 0) surface.placeRelative(0, inputTop)
                else surface.placeRelativeWithLayer(0, inputTop) {
                    transformOrigin = TransformOrigin(0.5f, 1f)
                    scaleY = (surface.height - offset).coerceAtLeast(0).toFloat() / surface.height
                }
                suggestions?.placeRelative(0, 0)
                notices?.placeRelative(0, inputTop + offset)
                val top = inputTop + offset + (notices?.height ?: 0)
                editor?.placeRelative(lerp(leading, 0, progress), top + lerp((compactHeight - editorHeight) / 2, 0, progress))
                fun Placeable.placeTool(x: Int, y: Int, alwaysVisible: Boolean = false) {
                    if (alwaysVisible || progress == 1f) placeRelative(x, y)
                    else if (progress > .5f) placeRelativeWithLayer(x, y) { alpha = 2f * progress - 1f }
                }
                fun buttonTop(button: Placeable): Int {
                    val center = layoutHeight - compactHeight + (compactHeight - button.height) / 2
                    return lerp(center, layoutHeight - inset - button.height, progress)
                }
                controls?.placeTool(0, layoutHeight - rowHeight)
                attach?.placeRelative(inset, buttonTop(attach))
                send?.placeTool(constraints.maxWidth - inset - send.width, buttonTop(send), sendWithDraft)
            }
        }
    }
}

/** 投稿作成・返信・会話の同じ操作を同じ順で並べる。選択と IME 変換は本文の所有者に戻す。 */
@Composable
internal fun ComposerToolGroup(
    colors: AndroidColors,
    value: TextFieldValue,
    change: (TextFieldValue) -> Unit,
    formatting: Boolean,
    setFormatting: (Boolean) -> Unit,
    focus: FocusRequester,
    onTool: (InputTool) -> Unit,
    files: Boolean,
    photos: Boolean,
    modifier: Modifier = Modifier,
    channel: Boolean = false,
    newPost: Boolean = false,
) {
    val background = if (newPost) colors.inputSurface else colors.settingsIconSurface
    Box(modifier.testTag("post-tools")) {
        if (!channel) {
            Spacer(Modifier.matchParentSize().padding(vertical = CompactTextActionDesign.surfaceInset)
                .testTag("post-tools-surface").background(background, CircleShape))
        }
        Row(
            Modifier.heightIn(min = AndroidControlSize.target)
                .then(if (formatting) Modifier.fillMaxWidth() else Modifier.horizontalScroll(rememberScrollState())),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            if (formatting) {
                ComposerButton(UiIcon.Close, androidLabel("composer.hideFormatting", "書式設定を閉じる"),
                    colors, Modifier.testTag("format-close"), active = true, channel = channel) {
                    setFormatting(false)
                    focus.requestFocus()
                }
                ComposerFormatRow(colors, enabled = value.composition == null, Modifier.weight(1f), standardButtons = true) { format ->
                    val edit = applyComposerFormat(value.text, value.selection, format)
                    change(TextFieldValue(edit.text, edit.selection))
                    focus.requestFocus()
                }
            } else {
                if (files) ComposerButton(UiIcon.Add, androidLabel("attachments.add", "ファイルを添付"), colors,
                    channel = channel) { onTool(InputTool.Attach) }
                if (photos) ComposerButton(UiIcon.Photo, androidLabel("android.post.selectPhotos", "写真を選択"), colors,
                    channel = channel) { onTool(InputTool.Photos) }
                @Composable fun EmojiAction() {
                    ComposerButton(UiIcon.Emoji, androidLabel("reactions.tabEmoji", "絵文字"), colors, channel = channel) {
                        if (value.composition != null) change(value.copy(composition = null))
                        onTool(InputTool.Emoji)
                    }
                }
                if (channel) EmojiAction()
                ComposerButton(UiIcon.Format, androidLabel("composer.showFormatting", "書式設定を表示する"),
                    colors, Modifier.testTag("format-toggle"), channel = channel) {
                    setFormatting(true)
                    focus.requestFocus()
                }
                if (!channel) EmojiAction()
            }
        }
    }
}

private fun Modifier.composerAction(label: String) =
    size(AndroidControlSize.target).semantics { contentDescription = label }
        .wrapContentSize().size(ChannelConversationDesign.toolDiameter)

@Composable
private fun ComposerButton(
    icon: UiIcon, label: String, colors: AndroidColors, modifier: Modifier = Modifier,
    enabled: Boolean = true, active: Boolean = false, channel: Boolean = true, onClick: () -> Unit,
) {
    if (!channel) {
        MaterialIconAction(icon, label, colors.inputText, onClick, enabled = enabled,
            iconSize = AndroidControlSize.compactIcon, modifier = modifier)
        return
    }
    val palette = MaterialTheme.colorScheme
    FilledTonalIconButton(
        onClick = onClick,
        modifier = modifier.composerAction(label),
        enabled = enabled,
        colors = if (active) IconButtonDefaults.filledTonalIconButtonColors(
            containerColor = palette.primaryContainer, contentColor = palette.onPrimaryContainer,
        ) else IconButtonDefaults.filledTonalIconButtonColors(
            containerColor = colors.settingsIconSurface, contentColor = colors.inputText,
        ),
    ) { UiGlyph(icon, LocalContentColor.current, AndroidControlSize.compactIcon) }
}

@Composable
private fun SendAction(state: InputState, colors: AndroidColors, onTool: (InputTool) -> Unit, channelComposer: Boolean = false) {
    val enabled = (state.text.isNotBlank() || state.hasAttachments) && state.canSend && (state.live || state.text.codePointCount() <= state.characterLimit)
    val label = if (state.live) androidLabel("android.composer.clearLive", "入力を消去") else androidLabel("messages.send", "送信")
    val icon = if (state.live) UiIcon.Delete else UiIcon.Send
    if (!channelComposer) {
        UiIconButton(icon, label, if (enabled) Color.Black else colors.inputHint, { onTool(InputTool.Send) },
            enabled = enabled, fill = if (enabled) colors.accent else Color.Transparent)
        return
    }
    FilledIconButton(
        onClick = { onTool(InputTool.Send) },
        modifier = Modifier.composerAction(label),
        enabled = enabled,
    ) {
        UiGlyph(icon, LocalContentColor.current, AndroidControlSize.compactIcon)
    }
}


/** Slack モバイル風の書式行。操作行の代わりに出し、選択範囲へ MFM の記法を入れる。IME 変換中は呼び出し側が無効にする。 */
@Composable
internal fun ComposerFormatRow(
    colors: AndroidColors, enabled: Boolean, modifier: Modifier,
    standardButtons: Boolean = false, onFormat: (ComposerFormat) -> Unit,
) {
    val label = androidLabel("composer.formatting", "書式設定")
    Row(
        modifier.testTag("format-toolbar").horizontalScroll(rememberScrollState()).semantics { contentDescription = label },
        verticalAlignment = Alignment.CenterVertically,
    ) {
        ComposerFormat.entries.forEach { format ->
            val description = androidLabel(format.titleKey, format.titleFallback)
            val target = Modifier.testTag("format-${format.name}")
            if (standardButtons) {
                MaterialIconAction(format.icon(), description, colors.inputText,
                    { onFormat(format) }, enabled = enabled, modifier = target)
            } else {
                UiIconButton(format.icon(), description, colors.inputText,
                    { onFormat(format) }, enabled = enabled, modifier = target)
            }
        }
    }
}

@Composable
internal fun CharacterCount(text: String, limit: Int, colors: AndroidColors) {
    if (text.length < limit - 100) return
    val remaining = limit - text.codePointCount()
    if (remaining <= 100) Text(if (remaining < 0) androidLabel("android.composer.overLimit", "${-remaining}文字超過", "count" to (-remaining).toString()) else androidLabel("android.composer.remaining", "残り${remaining}文字", "count" to remaining.toString()),
        Modifier.padding(horizontal = 12.dp), color = if (remaining < 0) colors.unread else colors.secondary, fontSize = 12.sp)
}

/**
 * 入力欄の即時装飾。記号は残して薄くし、中身に太字・斜体・取り消し線・コード背景・リンク色を当てる。
 * 文字列は変えず（送信内容・キャレット・選択範囲・IME 変換・読み上げは元のまま）、スタイルだけを付ける。
 */
internal class ComposerHighlightTransformation(private val colors: AndroidColors) : VisualTransformation {
    // 下書きが同じ間（キャレットや選択だけが動くとき）は、再解析しない。
    private var cachedText = ""
    private var cachedHighlights = emptyList<ComposerHighlight>()

    override fun filter(text: AnnotatedString): TransformedText {
        if (text.text != cachedText) {
            cachedHighlights = composerHighlights(text.text)
            cachedText = text.text
        }
        val styled = buildAnnotatedString {
            append(text.text)
            cachedHighlights.forEach { h ->
                val style = when (h.kind) {
                    ComposerHighlightKind.Marker -> SpanStyle(color = colors.inputHint)
                    ComposerHighlightKind.Bold -> SpanStyle(fontWeight = FontWeight.Bold)
                    ComposerHighlightKind.Italic -> SpanStyle(fontStyle = FontStyle.Italic)
                    ComposerHighlightKind.Strike -> SpanStyle(textDecoration = TextDecoration.LineThrough)
                    ComposerHighlightKind.Code, ComposerHighlightKind.Block -> SpanStyle(background = colors.inputBoundary.copy(alpha = 0.5f))
                    ComposerHighlightKind.Link -> SpanStyle(color = colors.link, textDecoration = TextDecoration.Underline)
                    ComposerHighlightKind.Quote -> SpanStyle(color = colors.secondary)
                }
                addStyle(style, h.start, h.end)
            }
        }
        return TransformedText(styled, OffsetMapping.Identity)
    }
}
