package zoo.android.ui

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.IconToggleButton
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ListItem
import androidx.compose.material3.ListItemDefaults
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ExposedDropdownMenuDefaults
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.material3.LocalTextStyle
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.withFrameNanos
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.drawscope.scale
import androidx.compose.ui.graphics.vector.PathParser
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.paneTitle
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun NewPostPage(
    screen: AndroidScreen.NewPost, colors: AndroidColors,
    dispatch: (AndroidUiAction) -> Unit,
    photo: @Composable (RecentPhoto, Modifier) -> Unit,
) {
    val design = PostComposerDesign
    val input = screen.input
    var describing by rememberSaveable { mutableStateOf<String?>(null) }
    var formatting by rememberSaveable { mutableStateOf(false) }
    val focusRequester = remember { FocusRequester() }
    var bodyFocused by remember { mutableStateOf(false) }
    var editing by remember { mutableStateOf(TextFieldValue(input.text, input.selection ?: TextRange(input.text.length))) }
    val value = if (editing.text == input.text && (input.selection == null || input.selection == editing.selection)) {
        editing
    } else TextFieldValue(input.text, input.selection ?: TextRange(input.text.length))
    val change: (TextFieldValue) -> Unit = {
        editing = it
        if (it.text != input.text) dispatch(AndroidUiAction.TextChanged(it.text))
        if (it.selection != input.selection) dispatch(AndroidUiAction.SelectInput(it.selection))
    }
    val title = if (screen.quoting != null) androidLabel("android.post.quoteRenote", "引用リノート")
        else androidLabel("android.post.new", "新しい投稿")
    TopAppBar(
        title = { Text(title, fontSize = PageHeaderDesign.title, fontWeight = AndroidWeights.emphasis, maxLines = 2) },
        modifier = Modifier.background(Brush.verticalGradient(listOf(colors.headerLight, colors.background))),
        navigationIcon = {
            MaterialIconAction(UiIcon.Back, androidLabel("home.back", "戻る"), colors.foreground,
                { dispatch(AndroidUiAction.Back) })
        },
        actions = {
            screen.visibility?.let { PostAudienceButton(it, screen.quoting?.postHeader?.audience, colors, dispatch) }
            screen.federate?.let { enabled ->
                FederationButton(enabled, colors) { dispatch(AndroidUiAction.OpenSetting("toggle-federation")) }
            }
            OmikujiHeaderAction(colors)
        },
        windowInsets = WindowInsets(0, 0, 0, 0),
        expandedHeight = maxOf(PageHeaderDesign.minHeight, with(LocalDensity.current) { (PageHeaderDesign.title * 2.4f).toDp() }),
        colors = TopAppBarDefaults.topAppBarColors(containerColor = Color.Transparent, titleContentColor = colors.foreground),
    )
    val showChannel = screen.visibility != null && screen.visibility != "followers"
    val currentChannel = screen.channels.firstOrNull { it.id == screen.channelId }
    val none = androidLabel("home.noChannel", "紐づけなし")
    val loading = androidLabel("home.loading", "読み込み中")
    val channelValue = currentChannel?.title ?: if (screen.channelPending) loading else none
    val postLabel = androidLabel("home.post", "投稿")
    var channelSheetExpanded by remember { mutableStateOf(false) }
    var resumeBodyEditing by remember { mutableStateOf(false) }
    val ime = WindowInsets.ime
    val density = LocalDensity.current
    val keyboard = LocalSoftwareKeyboardController.current
    val windowFocused = LocalWindowInfo.current.isWindowFocused
    LaunchedEffect(channelSheetExpanded, windowFocused) {
        if (!channelSheetExpanded && windowFocused && resumeBodyEditing) {
            withFrameNanos { }
            if (focusRequester.requestFocus()) keyboard?.show()
            resumeBodyEditing = false
        }
    }
    val channelSelector: @Composable () -> Unit = {
        PostChannelSelector(colors, channelValue, currentChannel, channelSheetExpanded) {
            resumeBodyEditing = bodyFocused && ime.getBottom(density) > 0
            if (resumeBodyEditing) keyboard?.hide()
            channelSheetExpanded = true
        }
    }
    // 長いチャンネル名を選ぶとボタンが別の行に移る。シートは同じ位置で閉じきる。
    if (showChannel && channelSheetExpanded) {
        PostChannelSheet(screen, colors, dispatch, none, loading, currentChannel) { channelSheetExpanded = false }
    }
    // 添付プレビューをどこまでスクロールしていても、説明の入力欄をすぐに表示する。
    screen.attached.firstOrNull { it.id == describing }?.let { item ->
        val done = { describing = null }
        ZooDialog(colors, onDismissRequest = done, text = {
            val label = androidLabel("android.attachments.descriptionOf", "画像の説明 · ${item.label}", "name" to item.label)
            LabeledField(label, item.description, colors, singleLine = false) { text ->
                if (text.codePointCount(0, text.length) <= 1000) dispatch(AndroidUiAction.DescribePhoto(item.id, text))
            }
        }) {
            DialogAction(androidLabel("android.common.done", "完了"), UiIcon.Check, click = done)
        }
    }
    // AndroidShell がナビゲーションバーと IME の下端インセットを消費する。
    Column(Modifier.fillMaxSize(), horizontalAlignment = Alignment.CenterHorizontally) {
        BoxWithConstraints(Modifier.weight(1f).widthIn(max = design.maxWidth).fillMaxWidth()) {
            val destinationGap = if (screen.federationPending) design.destinationGap else 0.dp
            val available = (maxHeight - design.destinationGap - destinationGap).coerceAtLeast(0.dp)
            val destinationHeight = if (screen.federationPending) available * design.destinationFraction else 0.dp
            val attachmentGap = if (screen.attached.isNotEmpty()) AndroidControlSize.postActionInset else 0.dp
            val bodyLine = with(LocalDensity.current) { CompletionDesign.postLineHeight.toDp() }
            val hasPreview = screen.quoting != null || screen.showPhotos || screen.attached.isNotEmpty()
            val minimum = if (hasPreview) AndroidControlSize.target else 0.dp
            val remaining = available - destinationHeight - design.gap * 3 - bodyLine - attachmentGap
            val attachmentHeight = minOf(remaining, available * design.attachmentFraction).coerceAtLeast(minimum)
            // 本文1行と添付操作が同時に入らないときは、両方をスクロールでたどれるようにする。
            // 投稿ボタンと連携先はこの領域の外に固定する。
            val compact = hasPreview && remaining < minimum
            val content = if (compact) Modifier.verticalScroll(rememberScrollState()) else Modifier.fillMaxHeight()
            val preview = if (compact) Modifier else Modifier.heightIn(max = attachmentHeight).verticalScroll(rememberScrollState())
            Column(content.fillMaxWidth().padding(start = design.inset, top = design.destinationGap, end = design.inset)) {
                Column(Modifier.heightIn(max = destinationHeight).verticalScroll(rememberScrollState())) {
                    if (screen.federationPending) {
                        Text(
                            androidLabel(
                                "home.federationPending",
                                "ActivityPubの利用可否を確認できていません。配信をオフにすると投稿できます。",
                            ),
                            color = colors.secondary,
                        )
                    }
                }
                val editor = if (compact) Modifier.height(bodyLine + design.gap * 2 + destinationGap) else Modifier.weight(1f)
                PostBodyEditor(screen, colors, value, change, focusRequester,
                    editor.padding(top = destinationGap), onFocusChanged = { bodyFocused = it })
                Column(
                    Modifier.padding(top = attachmentGap).then(preview)
                        .contentArrival(Triple(screen.showPhotos, screen.quoting?.id, screen.attached.size))
                        .testTag("post-attachments"),
                    verticalArrangement = Arrangement.spacedBy(design.gap),
                ) {
                    screen.quoting?.let { entry ->
                        Column(Modifier.fillMaxWidth().testTag("composer-quote").background(colors.inputSurface, design.attachmentShape)
                            .padding(start = 12.dp, end = 8.dp, top = 4.dp, bottom = 10.dp)) {
                            Text(androidLabel("home.quotedPost", "引用元の投稿"), color = colors.secondary, fontSize = 12.sp)
                            QuoteHeader(entry.author, entry.avatar, entry.postHeader?.authorEmojis.orEmpty(),
                                entry.postHeader?.dateTime.orEmpty(), colors) {
                                UiIconButton(UiIcon.Close, androidLabel("android.post.removeQuote", "引用元を外す"), colors.secondary, { dispatch(AndroidUiAction.RemoveQuote) },
                                    iconSize = AndroidControlSize.inlineIcon)
                            }
                            if (entry.body.isNotBlank()) {
                                EntryBody(entry.body, colors.foreground, entryTextSize, entry.emoji, maxLines = 3, mentionColors = colors,
                                    remoteHost = entry.remoteHost)
                            } else entry.media.firstOrNull()?.let { media ->
                                val label = when {
                                    media.sensitive -> androidLabel("android.channelEditor.sensitive", "センシティブな内容を含む")
                                    media.kind == TimelineMediaKind.Video -> androidLabel("android.media.video", "動画")
                                    else -> androidLabel("home.image", "画像")
                                }
                                Text(label, color = colors.secondary, fontSize = entryTextSize)
                            }
                        }
                    }
                    if (screen.showPhotos) {
                        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                            Text(androidLabel("attachments.recentPhotos", "最近の写真"), Modifier.weight(1f), color = colors.secondary, fontSize = 13.sp)
                            TextAction(androidLabel("android.post.selectPhotos", "写真を選択"), colors, icon = UiIcon.Photo, style = TextActionStyle.Plain) {
                                dispatch(AndroidUiAction.SystemPhotos)
                            }
                        }
                        LazyRow(
                            horizontalArrangement = Arrangement.spacedBy(design.gap),
                        ) {
                            items(screen.recent, key = { it.id }) { item ->
                                photo(item, Modifier.size(72.dp).clip(design.attachmentShape)
                                    .clickable(role = Role.Button) { dispatch(AndroidUiAction.SelectPhoto(item.id)) })
                            }
                        }
                    }
                    if (screen.attached.isNotEmpty()) {
                        // 投稿詳細のプロフィール操作を含むアバター列と同じ幅を差し引く。
                        screen.attached.chunked(4).forEach { photos ->
                            ApubPhotoGrid(photos.size, photos.singleOrNull()?.aspectRatio,
                                Modifier.padding(end = AndroidControlSize.target).testTag("draft-photo-grid")) { index, frame ->
                                val item = photos[index]
                                androidx.compose.runtime.key(item.id) { PostAttachmentTile(item, colors, dispatch, frame, photo) }
                            }
                        }
                        screen.attached.forEach { item ->
                            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                                Text(item.label, Modifier.weight(1f), color = colors.secondary,
                                    maxLines = 1, overflow = TextOverflow.Ellipsis)
                                UiIconButton(UiIcon.Create, androidLabel("android.attachments.editDescription", "${item.label}の説明を編集", "name" to item.label), colors.secondary,
                                    { describing = item.id }, iconSize = AndroidControlSize.inlineIcon)
                                UiIconButton(if (item.sensitive) UiIcon.EyeOff else UiIcon.Eye,
                                    if (item.sensitive) androidLabel("android.attachments.unmarkSensitive", "${item.label}のセンシティブ指定を解除", "name" to item.label)
                                    else androidLabel("android.attachments.markSensitive", "${item.label}をセンシティブに指定", "name" to item.label),
                                    colors.secondary, { dispatch(AndroidUiAction.SetPhotoSensitive(item.id, !item.sensitive)) },
                                    iconSize = AndroidControlSize.inlineIcon)
                            }
                        }
                    }
                }
            }
        }
        Box(Modifier.widthIn(max = design.maxWidth).fillMaxWidth().padding(horizontal = design.inset),
            contentAlignment = Alignment.CenterEnd) {
            CharacterCount(input.text, 1000, colors)
        }
        BoxWithConstraints(Modifier.widthIn(max = design.maxWidth).fillMaxWidth()) {
            val textMeasurer = rememberTextMeasurer()
            val labelStyle = MaterialTheme.typography.labelLarge.copy(fontSize = CompactTextActionDesign.labelSize)
            val textWidth = with(LocalDensity.current) {
                (textMeasurer.measure(channelValue, labelStyle, maxLines = 1).size.width +
                    textMeasurer.measure(postLabel, labelStyle, maxLines = 1).size.width).toDp()
            }
            val toolCount = if (input.postAttachmentsAvailable) 4 else 3
            val controlWidth = AndroidControlSize.target * toolCount + design.actionGap * 3 +
                CompactTextActionDesign.horizontalInset * 4 + AndroidControlSize.inlineIcon * 2 +
                AndroidControlSize.icon + AndroidControlSize.postToolbarCountGap * 2
            val inline = showChannel && !formatting && textWidth + controlWidth <= maxWidth - design.inset * 2
            Column {
                if (showChannel && !inline) {
                    Box(Modifier.padding(horizontal = design.inset).padding(top = CompactTextActionDesign.surfaceInset)) {
                        channelSelector()
                    }
                }
                Row(
                    Modifier.widthIn(max = design.maxWidth).fillMaxWidth()
                        .padding(start = design.inset, end = design.inset, bottom = AndroidControlSize.postActionInset,
                            top = if (showChannel && !inline) 0.dp else AndroidControlSize.postActionInset)
                        .height(IntrinsicSize.Min).testTag("post-actions"),
                    horizontalArrangement = Arrangement.spacedBy(design.actionGap),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Box(Modifier.weight(1f).fillMaxHeight(), contentAlignment = Alignment.CenterStart) {
                        ComposerToolGroup(
                            colors, value, change, formatting, { formatting = it }, focusRequester,
                            onTool = { tool ->
                                // 新規投稿の写真は既存の「最近の写真」とシステム選択を維持する。
                                val action = when {
                                    tool != InputTool.Photos -> AndroidUiAction.UseInputTool(tool)
                                    input.postAttachmentsAvailable -> AndroidUiAction.SystemPhotos
                                    else -> AndroidUiAction.UseInputTool(InputTool.Attach)
                                }
                                dispatch(action)
                            },
                            files = input.postAttachmentsAvailable, photos = true,
                            modifier = Modifier.fillMaxHeight(), newPost = true,
                        )
                    }
                    if (inline) channelSelector()
                    val enabled = input.canSend && input.text.codePointCount(0, input.text.length) <= 1000 &&
                        (input.text.isNotBlank() || screen.attached.isNotEmpty())
                    Button(
                        onClick = { dispatch(AndroidUiAction.UseInputTool(InputTool.Send)) },
                        enabled = enabled,
                        contentPadding = PaddingValues(
                            horizontal = CompactTextActionDesign.horizontalInset,
                            vertical = 0.dp,
                        ),
                    ) {
                        UiGlyph(UiIcon.Send, androidx.compose.material3.LocalContentColor.current, AndroidControlSize.inlineIcon)
                        Spacer(Modifier.width(AndroidControlSize.postToolbarCountGap))
                        Text(postLabel, fontSize = CompactTextActionDesign.labelSize)
                    }
                }
            }
        }
    }
}

@Composable
private fun PostAttachmentTile(
    item: RecentPhoto, colors: AndroidColors, dispatch: (AndroidUiAction) -> Unit,
    modifier: Modifier, photo: @Composable (RecentPhoto, Modifier) -> Unit,
) {
    Box(modifier.background(colors.inputSurface)) {
        photo(item, Modifier.matchParentSize())
        val control = Modifier.drawBehind {
            drawCircle(Color.Black.copy(alpha = 0.76f), radius = PostComposerDesign.attachmentControlDiameter.toPx() / 2)
        }
        if (item.failed) {
            Box(Modifier.matchParentSize().background(Color.Black.copy(alpha = 0.38f)))
            UiIconButton(UiIcon.Refresh, androidLabel("android.attachments.retryUpload", "${item.label}のアップロードを再試行", "name" to item.label),
                Color.White, { dispatch(AndroidUiAction.RetryFile(item.id)) },
                iconSize = AndroidControlSize.inlineIcon, modifier = Modifier.align(Alignment.TopStart).then(control))
        }
        UiIconButton(UiIcon.Close, androidLabel("android.attachments.removeNamed", "${item.label}を添付から外す", "name" to item.label),
            Color.White, { dispatch(AndroidUiAction.RemoveFile(item.id)) },
            iconSize = AndroidControlSize.inlineIcon, modifier = Modifier.align(Alignment.TopEnd).then(control))
    }
}

@Composable
private fun PostBodyEditor(
    screen: AndroidScreen.NewPost,
    colors: AndroidColors,
    value: TextFieldValue,
    change: (TextFieldValue) -> Unit,
    focusRequester: FocusRequester,
    modifier: Modifier,
    onFocusChanged: (Boolean) -> Unit,
) {
    val design = PostComposerDesign
    val input = screen.input
    var focused by remember { mutableStateOf(false) }
    val highlight = remember(colors) { ComposerHighlightTransformation(colors) }
    BoxWithConstraints(modifier.fillMaxWidth()) {
        val line = with(LocalDensity.current) { CompletionDesign.postLineHeight.toDp() }
        val completionHeight = maxHeight - line - design.gap * 2
        val showCompletion = completionHeight >= AndroidControlSize.target + CompletionDesign.panelPadding * 2
        val completion = composerCompletion(value, focused, input.mentionCandidates, showCompletion, change)
        Column(Modifier.fillMaxSize()) {
            if (showCompletion) Box(Modifier.heightIn(max = completionHeight)) { completion.Panel(colors) }
            Column(Modifier.weight(1f).fillMaxWidth().background(colors.inputSurface, design.surfaceShape)
                .testTag("post-body-surface")
                .padding(vertical = design.gap)) {
                BasicTextField(
                    value, change,
                    Modifier.fillMaxSize()
                        .focusRequester(focusRequester).onFocusChanged {
                            focused = it.isFocused
                            onFocusChanged(focused)
                        }
                        .then(completion.keys).testTag("post-body")
                        .padding(horizontal = design.inset),
                    textStyle = LocalTextStyle.current.copy(color = colors.foreground, fontSize = 17.sp,
                        lineHeight = CompletionDesign.postLineHeight),
                    cursorBrush = SolidColor(colors.inputText),
                    visualTransformation = highlight,
                    enabled = LocalPageInteractive.current,
                    decorationBox = { field ->
                        Box {
                            if (input.text.isEmpty()) {
                                val placeholder = if (screen.quoting == null) androidLabel("android.post.placeholder", "いま何してる？")
                                else androidLabel("android.post.quoteComment", "コメントを追加")
                                Text(placeholder, color = colors.inputHint)
                            }
                            field()
                        }
                    },
                )
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun PostChannelSelector(
    colors: AndroidColors, value: String, selected: SelectionItem?, expanded: Boolean, open: () -> Unit,
) {
    val label = androidLabel("home.channel", "連携先チャンネル")
    val menuState = if (expanded) androidLabel("androidTabs.railExpanded", "展開済み")
        else androidLabel("androidTabs.railCollapsed", "折りたたみ済み")
    FilledTonalButton(
        onClick = open,
        modifier = Modifier.widthIn(max = PostComposerDesign.destinationTriggerWidth)
            .semantics {
                contentDescription = "$label：$value"
                this.selected = selected != null
                stateDescription = menuState
            },
        colors = ButtonDefaults.filledTonalButtonColors(
            containerColor = colors.inputSurface,
            contentColor = colors.foreground,
        ),
        contentPadding = PaddingValues(horizontal = CompactTextActionDesign.horizontalInset),
    ) {
        UiGlyph(UiIcon.Channels, colors.secondary, AndroidControlSize.inlineIcon)
        Spacer(Modifier.width(AndroidControlSize.postToolbarCountGap))
        Text(value, Modifier.weight(1f, fill = false), fontSize = CompactTextActionDesign.labelSize,
            maxLines = 1, overflow = TextOverflow.Ellipsis)
        ExposedDropdownMenuDefaults.TrailingIcon(expanded)
    }
}

@Composable
private fun PostChannelSheet(
    screen: AndroidScreen.NewPost, colors: AndroidColors, dispatch: (AndroidUiAction) -> Unit,
    none: String, loading: String, selected: SelectionItem?, dismiss: () -> Unit,
) {
    val label = androidLabel("home.channel", "連携先チャンネル")
    var query by rememberSaveable { mutableStateOf("") }
    val listState = rememberLazyListState()
    val shown = remember(screen.channels, query) {
        val needle = query.trim().removePrefix("#").trimStart()
        screen.channels.filter { it.unavailable == null && it.title.contains(needle, ignoreCase = true) }
    }
    SelectionSheet(colors, dismiss = dismiss, modifier = Modifier.semantics { paneTitle = label }) { finish ->
        fun choose(id: String?) = finish { dispatch(AndroidUiAction.SelectPostChannel(id)) }
        val closeFocus = remember { FocusRequester() }
        LaunchedEffect(Unit) { closeFocus.requestFocus() }
        Column(Modifier.fillMaxWidth().heightIn(max = PostComposerDesign.destinationSheetHeight)
            .padding(horizontal = PostComposerDesign.inset).testTag("post-channel-sheet")) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(label, Modifier.weight(1f), fontSize = 17.sp, fontWeight = AndroidWeights.emphasis)
                MaterialIconAction(UiIcon.Close, androidLabel("common.close", "閉じる"), colors.foreground,
                    { finish {} }, modifier = Modifier.focusRequester(closeFocus))
            }
            LazyColumn(
                modifier = Modifier.weight(1f).selectableGroup().testTag("post-channel-options"),
                state = listState,
            ) {
                item { PostChannelOption(none, selected == null && !screen.channelPending, colors) { choose(null) } }
                if (screen.channelPending) item {
                    Text(loading, Modifier.padding(vertical = PostComposerDesign.gap), color = colors.secondary)
                }
                if (shown.isEmpty() && (!screen.channelPending || query.isNotBlank())) item {
                    Text(androidLabel("globalSearch.filters.noMatches", "見つかりません"),
                        Modifier.padding(vertical = PostComposerDesign.gap).testTag("post-channel-empty"),
                        color = colors.secondary)
                }
                items(shown, key = { it.id }) { option ->
                    PostChannelOption("#${option.title}", option.id == selected?.id, colors) { choose(option.id) }
                }
            }
            SearchInput(query, { text ->
                if (query != text) {
                    query = text
                    listState.requestScrollToItem(0)
                }
            }, androidLabel("globalSearch.filters.searchChannels", "チャンネル名で探す"),
                colors, Modifier.padding(vertical = AndroidControlSize.postActionInset).testTag("post-channel-search"))
        }
    }
}

@Composable
private fun PostChannelOption(text: String, chosen: Boolean, colors: AndroidColors, choose: () -> Unit) {
    ListItem(
        headlineContent = { Text(text) },
        modifier = Modifier.fillMaxWidth().heightIn(min = AndroidControlSize.target)
            .selectable(selected = chosen, role = Role.Button, onClick = choose),
        trailingContent = if (chosen) {
            { UiGlyph(UiIcon.Check, colors.foreground, AndroidControlSize.inlineIcon) }
        } else null,
        colors = ListItemDefaults.colors(containerColor = Color.Transparent, headlineColor = colors.foreground),
    )
}

@Composable
private fun PostAudienceButton(visibility: String, original: PostAudience?, colors: AndroidColors, dispatch: (AndroidUiAction) -> Unit) {
    val audience = PostAudience.fromApi(visibility) ?: return
    var expanded by remember { mutableStateOf(false) }
    Box {
        MaterialIconAction(audience.icon, "${androidLabel("home.audience", "公開範囲")}：${audience.localizedLabel()}", colors.foreground, { expanded = true },
            iconSize = AndroidControlSize.postToolbarIcon)
        ZooDropdownMenu(colors, expanded, onDismissRequest = { expanded = false }) {
            Column(Modifier.selectableGroup()) {
                for (option in PostAudience.optionsForQuote(original)) {
                    MenuOption(option.localizedLabel(), colors, option.icon, chosen = option == audience) {
                        expanded = false
                        dispatch(AndroidUiAction.SelectPostVisibility(option.apiValue))
                    }
                }
            }
        }
    }
}

@Composable
private fun FederationButton(enabled: Boolean, colors: AndroidColors, onToggle: () -> Unit) {
    val federateLabel = androidLabel("android.post.federate", "ActivityPub で配信")
    IconToggleButton(
        checked = enabled,
        onCheckedChange = { onToggle() },
        modifier = Modifier.size(AndroidControlSize.target).semantics {
            contentDescription = federateLabel
            role = Role.Switch
        },
    ) {
        // ActivityPub mark by mray, CC0. https://activitypub.rocks/images/ActivityPub-logo.svg
        val left = remember {
            PathParser().parsePathString("M10.91,4.44 0,10.74 0,13.26 8.73,8.22 8.73,18.30 10.91,19.56ZM6.55,12 2.18,14.52 6.55,17.04Z").toPath()
        }
        val right = remember {
            PathParser().parsePathString("M13.09,4.44 24,10.74 24,13.26 13.09,19.56 13.09,17.04 21.82,12 13.09,6.96ZM13.09,9.48 17.45,12 13.09,14.52Z").toPath()
        }
        Canvas(Modifier.size(AndroidControlSize.postToolbarIcon)) {
            scale(size.width / 24f, size.height / 24f, pivot = Offset.Zero) {
                drawPath(left, if (enabled) Color(0xff6d6d6d) else colors.secondary)
                drawPath(right, if (enabled) Color(0xfff1007e) else colors.secondary)
            }
        }
    }
}
