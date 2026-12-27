package zoo.android.ui

import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.OffsetMapping
import androidx.compose.ui.text.input.TransformedText
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextDecoration
import zoo.ComposerHighlight
import zoo.ComposerHighlightKind
import zoo.composerHighlights
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.relocation.BringIntoViewRequester
import androidx.compose.foundation.relocation.bringIntoViewRequester
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.ui.draw.clip
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.foundation.focusable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.gestures.detectVerticalDragGestures
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.text.BasicTextField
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
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.isCtrlPressed
import androidx.compose.ui.input.key.isMetaPressed
import androidx.compose.ui.input.key.isShiftPressed
import androidx.compose.ui.input.key.isAltPressed
import androidx.compose.ui.input.key.onKeyEvent
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.hideFromAccessibility
import androidx.compose.ui.input.key.type
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.layout.Measurable
import androidx.compose.ui.layout.Placeable
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.customActions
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

/** 一覧は全画面表示と送信だけを監視し、本文と選択範囲は入力欄で読む。 */
interface TimelineInput {
    val expanded: Boolean
    val lastSend: String?
    fun current(): InputState
}

data class InputState(val text: String = "", override val expanded: Boolean = false, val canSend: Boolean = true, val hasAttachments: Boolean = false, val mentionCandidates: MentionCandidates? = null,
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
    val translation: DraftTranslation? = null,
    val draftKey: String? = translation?.key,
) : TimelineInput {
    override fun current() = this
}

class MentionCandidates(
    val users: List<zoo.Row>,
    val memberIds: Set<String>,
    val broadcast: Boolean = true,
    val avatar: (zoo.Row) -> String? = { it.text("avatar_url").ifBlank { null } },
)

private val completionDispatcher = Dispatchers.Default.limitedParallelism(1)

@Composable
internal fun composerCompletion(
    field: TextFieldValue, focused: Boolean, candidates: MentionCandidates?, visible: Boolean,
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
    val pick: (String) -> Unit = { name ->
        val (text, caret) = zoo.insertCompletion(field.text, range, name)
        change(TextFieldValue(text, TextRange(caret)))
    }
    val keys = Modifier.onPreviewKeyEvent { event ->
        if (event.type != KeyEventType.KeyDown || field.composition != null || options.isEmpty() || !visible ||
            event.isCtrlPressed || event.isMetaPressed || event.isShiftPressed || event.isAltPressed
        ) {
            false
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
                pick(options[activeOption ?: 0].name)
                true
            }
            Key.Escape -> {
                dismissed = true
                true
            }
            else -> false
        }
    }
    return ComposerCompletion(keys, options, activeOption, channel, pick)
}

internal class ComposerCompletion(
    val keys: Modifier = Modifier,
    private val options: List<zoo.CompletionOption> = emptyList(),
    private val activeOption: Int? = null,
    private val channel: Boolean = false,
    private val pick: (String) -> Unit = {},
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
                options.forEachIndexed { index, option ->
                    val bringIntoView = remember { BringIntoViewRequester() }
                    if (index == (activeOption ?: 0)) {
                        LaunchedEffect(activeOption) { bringIntoView.bringIntoView() }
                    }
                    Row(
                        Modifier.fillMaxWidth().heightIn(min = AndroidControlSize.target)
                            .bringIntoViewRequester(bringIntoView)
                            .clip(RoundedCornerShape(4.dp))
                            .background(if (index == activeOption) colors.suggestionSelected else Color.Transparent)
                            .semantics { selected = index == activeOption }
                            .clickable(enabled = suggestionsVisible) { pick(option.name) }
                            .padding(horizontal = 8.dp, vertical = 4.dp),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        if (!channel) {
                            when (option.name) {
                                "channel", "here" -> UiGlyph(if (option.name == "channel") UiIcon.Groups else UiIcon.Bell,
                                    colors.secondary, CompletionDesign.avatar)
                                else -> TimelineAvatar(option.label, option.avatarUrl, colors, CompletionDesign.avatar)
                            }
                        }
                        Text((if (channel) "#" else "@") + option.name,
                            color = colors.foreground, fontSize = 14.sp, fontFamily = FontFamily.Monospace,
                            maxLines = 1, overflow = androidx.compose.ui.text.style.TextOverflow.Ellipsis)
                        if (option.label.isNotBlank() && option.label.removePrefix("@") != option.name) {
                            Text(option.label, Modifier.weight(1f), color = colors.secondary, fontSize = 14.sp, maxLines = 1,
                                overflow = androidx.compose.ui.text.style.TextOverflow.Ellipsis)
                        }
                    }
                }
            }
        }
    }
}

enum class InputTool { Attach, Emoji, Send, Expand }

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
    hideIdleHandle: Boolean = false,
    canResize: Boolean = true,
    onResizeChanged: (Boolean) -> Unit = {},
    composerHint: String? = null,
) {
    val state = input.current()
    // 再接続時は通信とメニューを閉じる。未編集の原文は同じ下書きに限って残す。
    val controls = remember(state.draftKey) { DraftControls() }
    LaunchedEffect(state.translation?.key) { if (state.translation == null) controls.menu = false }
    val translationScope = key(state.translation?.key) { rememberCoroutineScope() }
    var fieldValue by remember { mutableStateOf(TextFieldValue(state.text, state.selection ?: TextRange(state.text.length))) }
    val value = if (fieldValue.text == state.text && (state.selection == null || fieldValue.selection == state.selection)) {
        fieldValue
    } else TextFieldValue(state.text, state.selection ?: TextRange(state.text.length))
    val focusRequester = remember { FocusRequester() }
    val interactive = LocalPageInteractive.current
    LaunchedEffect(state.focusRequest) {
        if (interactive && state.focusRequest != 0) focusRequester.requestFocus()
    }
    var focused by remember { mutableStateOf(false) }
    var suggestionsVisible by remember { mutableStateOf(false) }
    val full = state.expanded
    var dragDistance by remember(full) { mutableStateOf(0.dp) }
    var compactHeight by remember { mutableStateOf(0.dp) }
    val showTools = full || focused || state.text.isNotEmpty()
    val persistedToolbar = LocalComposerFormatToolbar.current
    var localToolbarOpen by remember { mutableStateOf(false) }
    val toolbarOpen = persistedToolbar?.open ?: localToolbarOpen
    val setToolbarOpen = persistedToolbar?.setOpen ?: { localToolbarOpen = it }
    val toolbarVisible = toolbarOpen && showTools && !state.live
    val density = LocalDensity.current
    val expand by rememberUpdatedState { onTool(InputTool.Expand) }
    val resizeChanged by rememberUpdatedState(onResizeChanged)
    BoxWithConstraints(modifier.fillMaxWidth(), contentAlignment = Alignment.BottomCenter) {
        val minimum = maxOf(compactHeight, AndroidControlSize.target * 2 + AndroidControlSize.inputHandleHeight)
            .coerceAtMost(maxHeight)
        val maxTravel = if (full) maxHeight - minimum else (maxHeight - compactHeight).coerceAtLeast(0.dp)
        val drag = if (full) dragDistance.coerceIn(-maxTravel, 0.dp) else dragDistance.coerceIn(0.dp, maxTravel)
        val height = when {
            full -> (maxHeight + drag).coerceIn(minimum, maxHeight)
            drag > 0.dp -> (compactHeight + drag).coerceAtMost(maxHeight)
            else -> null
        }
        val adjustable = height != null
        val dragThreshold by rememberUpdatedState(
            if (maxTravel > 0.dp) minOf(AndroidControlSize.inputExpandThreshold, maxTravel)
            else AndroidControlSize.inputExpandThreshold,
        )
        val change: (TextFieldValue) -> Unit = {
            fieldValue = it
            if (it.text != state.text) textChanged(it.text)
            if (state.selection != it.selection) onSelection(it.selection)
        }
        val completion = composerCompletion(value, focused, state.mentionCandidates, suggestionsVisible, change)
        val highlightTransformation = remember(colors) { ComposerHighlightTransformation(colors) }
        val field: @Composable (Modifier) -> Unit = { placement ->
            BasicTextField(
                enabled = interactive,
                value = value,
                onValueChange = change,
                modifier = placement.focusRequester(focusRequester).onFocusChanged { focused = it.isFocused }
                    .then(completion.keys)
                    .semantics { composerHint?.let { contentDescription = it } }
                    .padding(horizontal = 12.dp, vertical = 8.dp),
                textStyle = LocalTextStyle.current.copy(color = colors.inputText, fontSize = entryTextSize, lineHeight = entryLineHeight),
                cursorBrush = SolidColor(colors.inputText),
                visualTransformation = highlightTransformation,
                minLines = 1,
                maxLines = if (adjustable) Int.MAX_VALUE else if (showTools) 6 else 1,
                decorationBox = { inner ->
                    Box {
                        if (state.text.isEmpty()) Text(if (state.live) androidLabel("android.composer.liveHint", "入力中の内容を参加者に共有") else composerHint ?: androidLabel("messages.compose", "メッセージを送信"), color = colors.inputHint, fontSize = 16.sp)
                        inner()
                    }
                },
            )
        }
        Layout(
            modifier = Modifier.fillMaxWidth()
            .then(if (height != null) Modifier.height(height) else Modifier)
            .onSizeChanged {
                if (!full && drag == 0.dp) compactHeight = with(density) { it.height.toDp() }
            },
            contents = listOf(
                { Spacer(Modifier.testTag("composer-surface").background(colors.inputSurface)) },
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
                    val handleAction = if (full) androidLabel("android.composer.shrink", "入力欄を縮める")
                        else androidLabel("android.composer.grow", "入力欄を広げる")
                    if (canResize && (!hideIdleHandle || showTools)) Box(
                        Modifier.fillMaxWidth().height(AndroidControlSize.inputHandleHeight)
                            .pointerInput(full) {
                                fun resetDrag() {
                                    dragDistance = 0.dp
                                    resizeChanged(false)
                                }
                                try {
                                    detectVerticalDragGestures(
                                        onDragStart = { resizeChanged(true) },
                                        onDragCancel = ::resetDrag,
                                        onDragEnd = {
                                            val distance = if (full) -dragDistance else dragDistance
                                            if (distance >= dragThreshold) expand()
                                            resetDrag()
                                        },
                                    ) { _, delta -> dragDistance -= delta.toDp() }
                                } finally {
                                    resetDrag()
                                }
                            }.onKeyEvent { event ->
                                val activatesHandle = when (event.key) {
                                    Key.Enter, Key.NumPadEnter, Key.DirectionCenter, Key.Spacebar -> true
                                    else -> false
                                }
                                if (event.type == KeyEventType.KeyUp && activatesHandle) {
                                    expand()
                                    true
                                } else false
                            }.focusable().semantics {
                                val action = handleAction
                                contentDescription = action
                                customActions = listOf(CustomAccessibilityAction(action) { expand(); true })
                            },
                        contentAlignment = Alignment.Center,
                    ) {
                        Box(Modifier.size(28.dp, 3.dp).background(colors.inputHint, CircleShape))
                    }
                },
                {
                    Row(
                        Modifier.fillMaxWidth()
                            .padding(horizontal = if (showTools) 0.dp else AndroidControlSize.inputEdgeInset),
                        verticalAlignment = if (adjustable) Alignment.Top else Alignment.CenterVertically,
                    ) {
                        if (!showTools && !state.live) UiIconButton(UiIcon.Attach, androidLabel("android.composer.attach", "添付"), colors.inputText, { onTool(InputTool.Attach) })
                        field(Modifier.weight(1f).then(if (adjustable) Modifier.fillMaxHeight() else Modifier))
                        if (!showTools) SendAction(state, colors, onTool)
                    }
                },
                {
                    Column(Modifier.fillMaxWidth().padding(bottom = AndroidControlSize.inputEdgeInset)) {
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
                                if (toolbarVisible) {
                                    // 操作行をその場で書式行に切り替える。フォーカスと選択範囲、IME 変換は入力欄に残す。
                                    UiIconButton(UiIcon.Close, androidLabel("composer.hideFormatting", "書式設定を閉じる"), colors.inputText,
                                        { setToolbarOpen(false); focusRequester.requestFocus() },
                                        fill = colors.suggestionSelected, modifier = Modifier.testTag("format-close"))
                                    ComposerFormatRow(colors, enabled = value.composition == null, Modifier.weight(1f)) { format ->
                                        val edit = applyComposerFormat(value.text, value.selection, format)
                                        change(TextFieldValue(edit.text, edit.selection))
                                        focusRequester.requestFocus()
                                    }
                                } else {
                                    if (!state.live) {
                                        UiIconButton(UiIcon.Attach, androidLabel("android.composer.attach", "添付"), colors.inputText, { onTool(InputTool.Attach) })
                                        UiIconButton(UiIcon.Format, androidLabel("composer.showFormatting", "書式設定を表示する"), colors.inputText,
                                            { setToolbarOpen(true); focusRequester.requestFocus() },
                                            modifier = Modifier.testTag("format-toggle"))
                                        UiIconButton(UiIcon.Emoji, androidLabel("reactions.tabEmoji", "絵文字"), colors.inputText, { onTool(InputTool.Emoji) }, enabled = value.composition == null)
                                    }
                                    state.translation?.let { draft ->
                                        DraftTranslationButtons(controls, draft, value.text,
                                            state.canSend && value.composition == null, colors, translationScope)
                                    }
                                    Spacer(Modifier.weight(1f))
                                }
                                SendAction(state, colors, onTool)
                            }
                        }
                    }
                },
            ),
        ) { slots, constraints ->
            val (surfaceSlot, noticesSlot, suggestionsSlot, handleSlot) = slots
            val (editorSlot, controlsSlot) = slots.drop(4)
            val available = constraints.copy(minWidth = 0, minHeight = 0)
            fun List<Measurable>.measureWithin(height: Int, fill: Boolean = false) =
                singleOrNull()?.measure(available.copy(minHeight = if (fill) height else 0, maxHeight = height))
            fun spaceAfter(height: Int, used: Int) =
                if (height == Constraints.Infinity) height else (height - used).coerceAtLeast(0)

            val controls = controlsSlot.measureWithin(available.maxHeight)
            var remaining = spaceAfter(available.maxHeight, controls?.height ?: 0)
            val handle = handleSlot.measureWithin(remaining)
            remaining = spaceAfter(remaining, handle?.height ?: 0)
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
            if (adjustable) {
                suggestions = measureSuggestions(spaceAfter(remaining, editorMinimum))
                editor = editorSlot.measureWithin(spaceAfter(remaining, suggestions?.height ?: 0), fill = true)
            } else {
                editor = editorSlot.measureWithin(remaining)
                suggestions = measureSuggestions(spaceAfter(remaining, editor?.height ?: 0))
            }
            suggestionsVisible = suggestions != null

            val placed = listOfNotNull(suggestions, notices, handle, editor)
            val usedHeight = placed.sumOf { it.height } + (controls?.height ?: 0)
            val layoutHeight = usedHeight.coerceIn(constraints.minHeight, constraints.maxHeight)
            // トレイの上角から入力面の色がのぞかないよう、背景はトレイの下端から描く。
            val inputTop = suggestions?.height ?: 0
            val surface = surfaceSlot.single().measure(Constraints.fixed(constraints.maxWidth, layoutHeight - inputTop))
            layout(constraints.maxWidth, layoutHeight) {
                surface.placeRelative(0, inputTop)
                var y = 0
                placed.forEach {
                    it.placeRelative(0, y)
                    y += it.height
                }
                controls?.placeRelative(0, layoutHeight - controls.height)
            }
        }
    }
}

@Composable
private fun SendAction(state: InputState, colors: AndroidColors, onTool: (InputTool) -> Unit) {
    val enabled = (state.text.isNotBlank() || state.hasAttachments) && state.canSend && (state.live || state.text.codePointCount() <= state.characterLimit)
    UiIconButton(
        if (state.live) UiIcon.Delete else UiIcon.Send,
        if (state.live) androidLabel("android.composer.clearLive", "入力を消去") else androidLabel("messages.send", "送信"), if (enabled) Color.Black else colors.inputHint,
        action = { onTool(InputTool.Send) },
        enabled = enabled,
        fill = if (enabled) colors.accent else Color.Transparent,
    )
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
