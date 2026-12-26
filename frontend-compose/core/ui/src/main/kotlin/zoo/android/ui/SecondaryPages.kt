package zoo.android.ui

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.material3.LocalTextStyle
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.drawscope.scale
import androidx.compose.ui.graphics.vector.PathParser
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

data class SelectionItem(
    val id: String,
    val title: String,
    val detail: String? = null,
    val isUserName: Boolean = false,
    val selected: Boolean? = null,
    val unavailable: String? = null,
)
@Composable
internal fun DraftAttachment(name: String, failed: Boolean, colors: AndroidColors,
    retry: () -> Unit, remove: () -> Unit, preview: @Composable (Modifier) -> Unit) {
    Box(Modifier.size(96.dp).clip(RoundedCornerShape(10.dp)).background(colors.inputSurface)) {
        preview(Modifier.fillMaxSize())
        if (failed) {
            Box(Modifier.matchParentSize().background(Color.Black.copy(alpha = 0.38f)))
            UiIconButton(UiIcon.Refresh, androidLabel("android.attachments.retryUpload", "${name}のアップロードを再試行", "name" to name), Color.White, retry,
                fill = Color.Black.copy(alpha = 0.76f), iconSize = 22.dp,
                modifier = Modifier.align(Alignment.Center).offset(x = (-16).dp).size(40.dp))
        }
        UiIconButton(UiIcon.Close, androidLabel("android.attachments.removeNamed", "${name}を添付から外す", "name" to name), Color.White, remove,
            fill = Color.Black.copy(alpha = 0.76f), iconSize = 16.dp,
            modifier = Modifier.align(Alignment.TopEnd).padding(3.dp).size(26.dp))
    }
}

data class RecentPhoto(val id: String, val label: String, val failed: Boolean = false, val description: String = "", val sensitive: Boolean = false)

@Composable
internal fun DirectoryPage(
    title: String, query: String, results: List<SelectionItem>, colors: AndroidColors,
    back: () -> Unit, search: (String) -> Unit, select: (String) -> Unit,
    submit: String?, canSubmit: Boolean, encryption: Boolean?, encryptionLocked: Boolean, onSubmit: () -> Unit, onEncryption: () -> Unit,
) {
    PageHeader(title, colors, onBack = back)
    Column(Modifier.fillMaxSize().padding(vertical = 16.dp)) {
        SearchInput(query, search, androidLabel("search.action", "検索"), colors, Modifier.padding(horizontal = 16.dp))
        LazyColumn(Modifier.weight(1f), contentPadding = PaddingValues(vertical = 8.dp)) {
            items(results, key = { it.id }) { item ->
                LabeledRow(item.title, item.detail, colors, Modifier.clickable(enabled = item.unavailable == null, role = Role.Button) { select(item.id) },
                    titleWeight = if (item.isUserName) AndroidWeights.userName else AndroidWeights.body) {
                    val selected = item.selected
                    if (item.unavailable != null) Text(item.unavailable, color = colors.secondary, fontSize = 13.sp)
                    else if (selected == null) UiGlyph(UiIcon.Next, colors.secondary, iconSize = AndroidControlSize.inlineIcon)
                    else androidx.compose.material3.Checkbox(selected, onCheckedChange = null)
                }
            }
        }
        if (encryption != null) {
            Row(Modifier.fillMaxWidth().heightIn(min = AndroidControlSize.target)
                .toggleable(encryptionLocked || encryption, enabled = !encryptionLocked, role = Role.Switch) { onEncryption() }
                .padding(horizontal = 16.dp),
                verticalAlignment = Alignment.CenterVertically) {
                Text(androidLabel("e2ee.title", "エンドツーエンド暗号化"), Modifier.weight(1f), color = colors.foreground)
                SettingsSwitch(encryptionLocked || encryption, onCheckedChange = null, enabled = !encryptionLocked)
            }
        }
        if (submit != null) Box(Modifier.fillMaxWidth().padding(horizontal = 16.dp), contentAlignment = Alignment.CenterEnd) {
            TextAction(submit, colors, canSubmit, icon = UiIcon.Bubble, click = onSubmit)
        }
    }
}

@Composable
internal fun NewPostPage(
    screen: AndroidScreen.NewPost, colors: AndroidColors,
    dispatch: (AndroidUiAction) -> Unit,
    photo: @Composable (RecentPhoto, Modifier) -> Unit,
) {
    val input = screen.input
    var describing by androidx.compose.runtime.saveable.rememberSaveable { mutableStateOf<String?>(null) }
    PageHeader(if (screen.quoting != null) androidLabel("android.post.quoteRenote", "引用リノート") else androidLabel("android.post.new", "新しい投稿"), colors, onBack = { dispatch(AndroidUiAction.Back) }) {
        screen.visibility?.let { PostAudienceButton(it, screen.quoting?.postHeader?.audience, colors, dispatch) }
        screen.federate?.let { enabled ->
            FederationButton(enabled, colors) { dispatch(AndroidUiAction.OpenSetting("toggle-federation")) }
        }
    }
    Column(Modifier.fillMaxSize().imePadding()) {
        if (screen.visibility != null && screen.visibility != "followers") {
            PostChannelSelector(screen, colors, dispatch)
        }
        if (screen.federationPending) {
            Text(
                androidLabel(
                    "home.federationPending",
                    "ActivityPubの利用可否を確認できていません。配信をオフにすると投稿できます。",
                ),
                modifier = Modifier.padding(horizontal = 16.dp, vertical = 4.dp),
                color = colors.secondary,
            )
        }
        var editing by remember { mutableStateOf(TextFieldValue(input.text, input.selection ?: TextRange(input.text.length))) }
        val value = if (editing.text == input.text && (input.selection == null || input.selection == editing.selection)) {
            editing
        } else TextFieldValue(input.text, input.selection ?: TextRange(input.text.length))
        var focused by remember { mutableStateOf(false) }
        val change: (TextFieldValue) -> Unit = {
            editing = it
            if (it.text != input.text) dispatch(AndroidUiAction.TextChanged(it.text))
            if (it.selection != input.selection) dispatch(AndroidUiAction.SelectInput(it.selection))
        }
        // 操作列や添付を測った残りから本文 1 行分を確保し、候補だけをスクロールする。
        BoxWithConstraints(Modifier.weight(1f).fillMaxWidth()) {
            val line = with(androidx.compose.ui.platform.LocalDensity.current) { CompletionDesign.postLineHeight.toDp() }
            val available = maxHeight - line - CompletionDesign.postPadding * 2
            val showPanel = available >= AndroidControlSize.target + CompletionDesign.panelPadding * 2
            val completion = composerCompletion(value, focused, input.mentionCandidates, showPanel, change)
            Column(Modifier.fillMaxSize()) {
                if (showPanel) Box(Modifier.heightIn(max = available)) { completion.Panel(colors) }
                BasicTextField(
                    value, change,
                    Modifier.weight(1f).fillMaxWidth().onFocusChanged { focused = it.isFocused }.then(completion.keys).padding(CompletionDesign.postPadding),
                    textStyle = LocalTextStyle.current.copy(color = colors.foreground, fontSize = 17.sp, lineHeight = CompletionDesign.postLineHeight),
                    cursorBrush = SolidColor(colors.inputText),
                    decorationBox = { field ->
                        Box {
                            if (input.text.isEmpty()) Text(if (screen.quoting == null) androidLabel("android.post.placeholder", "いま何してる？") else androidLabel("android.post.quoteComment", "コメントを追加"), color = colors.inputHint)
                            field()
                        }
                    },
                )
            }
        }
        screen.quoting?.let { entry ->
            Column(Modifier.fillMaxWidth().padding(start = 16.dp, end = 16.dp, bottom = 12.dp)
                .testTag("composer-quote").background(colors.inputSurface, RoundedCornerShape(12.dp))
                .padding(start = 12.dp, end = 8.dp, top = 4.dp, bottom = 10.dp)) {
                QuoteHeader(entry.author, entry.avatar, entry.postHeader?.authorEmojis.orEmpty(),
                    entry.postHeader?.dateTime.orEmpty(), colors) {
                    UiIconButton(UiIcon.Close, androidLabel("android.post.removeQuote", "引用元を外す"), colors.secondary, { dispatch(AndroidUiAction.RemoveQuote) },
                        iconSize = 16.dp, modifier = Modifier.size(32.dp))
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
        CharacterCount(input.text, 1000, colors)
        if (screen.showPhotos) {
            Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp), verticalAlignment = Alignment.CenterVertically) {
                Text(androidLabel("attachments.recentPhotos", "最近の写真"), Modifier.weight(1f), color = colors.secondary, fontSize = 13.sp)
                TextAction(androidLabel("android.post.selectPhotos", "写真を選択"), colors, icon = UiIcon.Photo, style = TextActionStyle.Plain) {
                    dispatch(AndroidUiAction.SystemPhotos)
                }
            }
            LazyRow(
                contentPadding = PaddingValues(horizontal = 16.dp, vertical = 4.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                items(screen.recent, key = { it.id }) { item ->
                    photo(item, Modifier.size(72.dp).clip(RoundedCornerShape(10.dp))
                        .clickable(role = Role.Button) { dispatch(AndroidUiAction.SelectPhoto(item.id)) })
                }
            }
        }
        if (screen.attached.isNotEmpty()) LazyRow(
            contentPadding = PaddingValues(horizontal = 16.dp, vertical = 4.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            items(screen.attached, key = { it.id }) { item ->
                Column {
                    DraftAttachment(item.label, item.failed, colors,
                        retry = { dispatch(AndroidUiAction.RetryFile(item.id)) },
                        remove = { dispatch(AndroidUiAction.RemoveFile(item.id)) }) { modifier ->
                        photo(item, modifier)
                    }
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        UiIconButton(UiIcon.Create, androidLabel("android.attachments.editDescription", "${item.label}の説明を編集", "name" to item.label), colors.secondary,
                            { describing = item.id }, iconSize = 18.dp, modifier = Modifier.size(44.dp, 36.dp))
                        UiIconButton(if (item.sensitive) UiIcon.EyeOff else UiIcon.Eye,
                            if (item.sensitive) androidLabel("android.attachments.unmarkSensitive", "${item.label}のセンシティブ指定を解除", "name" to item.label)
                            else androidLabel("android.attachments.markSensitive", "${item.label}をセンシティブに指定", "name" to item.label),
                            colors.secondary, { dispatch(AndroidUiAction.SetPhotoSensitive(item.id, !item.sensitive)) },
                            iconSize = 18.dp, modifier = Modifier.size(44.dp, 36.dp))
                    }
                }
            }
        }
        screen.attached.firstOrNull { it.id == describing }?.let { item ->
            Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 4.dp),
                verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Column(Modifier.weight(1f)) {
                    LabeledField(androidLabel("android.attachments.descriptionOf", "画像の説明 · ${item.label}", "name" to item.label), item.description, colors, singleLine = false) { text ->
                        if (text.codePointCount(0, text.length) <= 1000) dispatch(AndroidUiAction.DescribePhoto(item.id, text))
                    }
                }
                TextAction(androidLabel("android.common.done", "完了"), colors, style = TextActionStyle.Plain) { describing = null }
            }
        }
        Row(
            Modifier.fillMaxWidth().background(colors.inputSurface).testTag("post-actions")
                .padding(AndroidControlSize.postActionInset),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            UiIconButton(UiIcon.Attach, androidLabel("android.post.photo", "写真"), colors.inputText, { dispatch(AndroidUiAction.UseInputTool(InputTool.Attach)) })
            UiIconButton(UiIcon.Emoji, androidLabel("reactions.tabEmoji", "絵文字"), colors.inputText, { dispatch(AndroidUiAction.UseInputTool(InputTool.Emoji)) })
            Spacer(Modifier.weight(1f))
            val enabled = input.canSend && input.text.codePointCount(0, input.text.length) <= 1000 && (input.text.isNotBlank() || screen.attached.isNotEmpty())
            TextAction(androidLabel("home.post", "投稿"), colors, enabled, icon = UiIcon.Send) { dispatch(AndroidUiAction.UseInputTool(InputTool.Send)) }
        }
    }
}

@Composable
internal fun BrandPage(
    title: String, detail: String, colors: AndroidColors, loading: Boolean = false,
    detailWeight: FontWeight = AndroidWeights.body,
    compact: Boolean = false,
    badge: @Composable () -> Unit = { ZooBadge(colors, Modifier.size(88.dp)) },
    headerAction: (@Composable () -> Unit)? = null,
    scrollHeight: Dp? = null,
    actions: @Composable ColumnScope.() -> Unit,
) {
    Column(
        Modifier.fillMaxSize().background(Brush.verticalGradient(listOf(colors.headerLight, colors.background), endY = 680f))
            .then(when {
                compact -> Modifier.verticalScroll(rememberScrollState()).padding(8.dp)
                scrollHeight != null -> Modifier.verticalScroll(rememberScrollState()).heightIn(min = scrollHeight).padding(24.dp)
                else -> Modifier.padding(24.dp)
            }),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        if (headerAction != null) Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.CenterEnd) { headerAction() }
        if (!compact) {
            Spacer(Modifier.weight(2f))
            badge()
        }
        Text(title, color = colors.foreground, fontSize = 32.sp, fontWeight = AndroidWeights.emphasis)
        if (detail.isNotEmpty()) Text(detail, color = colors.secondary, fontSize = 16.sp, fontWeight = detailWeight, textAlign = TextAlign.Center)
        if (loading) CircularProgressIndicator(Modifier.size(22.dp), color = colors.accent, strokeWidth = 2.dp)
        if (!compact) Spacer(Modifier.weight(3f))
        actions()
    }
}

@Composable
internal fun ChannelEditorPage(
    screen: AndroidScreen.EditChannel,
    colors: AndroidColors,
    dispatch: (AndroidUiAction) -> Unit,
) {
    val back = { dispatch(AndroidUiAction.Back) }
    if (screen.parent == TopPage.Settings || screen.channelDetails != null) {
        SettingsFrame(screen.title, colors, back) { ChannelEditorContent(screen, colors, dispatch) }
    } else {
        PageHeader(screen.title, colors, onBack = back)
        ChannelEditorContent(screen, colors, dispatch)
    }
}

@Composable
private fun ChannelEditorContent(
    screen: AndroidScreen.EditChannel,
    colors: AndroidColors,
    dispatch: (AndroidUiAction) -> Unit,
) {
    Column(Modifier.fillMaxSize().imePadding().verticalScroll(rememberScrollState()).padding(16.dp), verticalArrangement = Arrangement.spacedBy(16.dp)) {
        screen.description2?.let { Text(it, color = colors.secondary, fontSize = 14.sp) }
        if (screen.offline) {
            Text(androidLabel("offline.bannerTitle", "オフラインです"), Modifier.testTag("editor-offline"), color = colors.secondary, fontSize = 14.sp)
        } else if (screen.loading) {
            androidx.compose.material3.CircularProgressIndicator(Modifier.align(Alignment.CenterHorizontally), color = colors.accent)
        } else if (screen.loadFailed) {
            Row(Modifier.fillMaxWidth().testTag("editor-load-failed"), verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(androidLabel("activitypubSettings.loadError", "プロフィールを読み込めませんでした"), Modifier.weight(1f), color = colors.secondary, fontSize = 14.sp)
                TextAction(androidLabel("offline.retry", "再試行"), colors, icon = UiIcon.Refresh) {
                    dispatch(AndroidUiAction.RetryPublicProfile)
                }
            }
        } else {
            LabeledField(screen.nameLabel ?: androidLabel("android.channelEditor.name", "チャンネル名"), screen.name, colors, singleLine = true, hint = screen.nameHint) {
                dispatch(AndroidUiAction.ChannelNameChanged(it))
            }
            LabeledField(screen.descriptionLabel ?: androidLabel("android.channelEditor.description", "説明"), screen.description, colors, singleLine = false) {
                dispatch(AndroidUiAction.ChannelDescriptionChanged(it))
            }
        }
        screen.channelDetails?.let { details ->
            SettingsGroupColumn(details, colors, open = {}, toggle = { id, _ -> dispatch(AndroidUiAction.OpenSetting(id)) })
        }
        screen.saveError?.let { Text(it, color = colors.unread, fontSize = 14.sp) }
        screen.notice?.let { Text(it, Modifier.testTag("editor-notice"), color = colors.secondary, fontSize = 13.sp) }
        val options = listOf(
            Triple("channel-private", androidLabel("slackImport.private", "非公開"), screen.privateChannel),
            Triple("channel-encrypted", androidLabel("e2ee.title", "エンドツーエンド暗号化"), screen.encrypted),
            Triple("channel-sensitive", androidLabel("android.channelEditor.sensitive", "センシティブな内容を含む"), screen.sensitive),
        )
        options.forEach { (id, label, selection) ->
            if (selection != null) Row(
                Modifier.fillMaxWidth().heightIn(min = 48.dp)
                    .toggleable(selection, role = Role.Switch) { dispatch(AndroidUiAction.OpenSetting(id)) },
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(label, Modifier.weight(1f), color = colors.foreground)
                SettingsSwitch(selection, onCheckedChange = null)
            }
            if (id == "channel-encrypted" && screen.privateChannel != null && screen.creating) {
                Text(if (selection == true) androidLabel("android.channelEditor.publicRemovesEncryption", "公開に切り替えると暗号化は解除されます。") else androidLabel("android.channelEditor.encryptionNeedsPrivate", "暗号化を利用するにはチャンネルを非公開にします。"),
                    color = colors.secondary, fontSize = 13.sp)
            }
        }
        Spacer(Modifier.weight(1f))
        Box(Modifier.fillMaxWidth(), contentAlignment = if (screen.channelDetails != null) Alignment.Center else Alignment.CenterEnd) {
            TextAction(screen.submitLabel, colors, screen.canSubmit,
                icon = if (screen.creating) UiIcon.Add else UiIcon.Save) { dispatch(AndroidUiAction.SubmitChannel) }
        }
    }
}

@Composable
private fun PostChannelSelector(
    screen: AndroidScreen.NewPost, colors: AndroidColors, dispatch: (AndroidUiAction) -> Unit,
) {
    var expanded by remember { mutableStateOf(false) }
    val label = androidLabel("home.channel", "連携先チャンネル")
    val none = androidLabel("home.noChannel", "紐づけなし")
    val selected = screen.channels.firstOrNull { it.id == screen.channelId }
    val value = when {
        selected != null -> selected.title
        screen.channelPending -> androidLabel("home.loading", "読み込み中")
        else -> none
    }
    Box(Modifier.padding(horizontal = 16.dp)) {
        TextAction(
            value,
            colors,
            style = TextActionStyle.Plain,
            modifier = Modifier.semantics { contentDescription = "$label：$value" },
            icon = UiIcon.Channels,
        ) { expanded = true }
        ZooDropdownMenu(colors, expanded, onDismissRequest = { expanded = false }) {
            Column(Modifier.selectableGroup()) {
                MenuOption(none, colors, chosen = selected == null && !screen.channelPending) {
                    expanded = false
                    dispatch(AndroidUiAction.SelectPostChannel(null))
                }
                for (channel in screen.channels) {
                    MenuOption("#${channel.title}", colors, chosen = channel.id == selected?.id) {
                        expanded = false
                        dispatch(AndroidUiAction.SelectPostChannel(channel.id))
                    }
                }
            }
        }
    }
}

@Composable
private fun PostAudienceButton(visibility: String, original: PostAudience?, colors: AndroidColors, dispatch: (AndroidUiAction) -> Unit) {
    val audience = PostAudience.fromApi(visibility) ?: return
    var expanded by remember { mutableStateOf(false) }
    Box {
        UiIconButton(audience.icon, "${androidLabel("home.audience", "公開範囲")}：${audience.localizedLabel()}", colors.foreground, { expanded = true })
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
    Box(
        Modifier.size(AndroidControlSize.target).clip(CircleShape)
            .toggleable(value = enabled, role = Role.Switch, onValueChange = { onToggle() })
            .semantics { contentDescription = federateLabel },
        contentAlignment = Alignment.Center,
    ) {
        // ActivityPub mark by mray, CC0. https://activitypub.rocks/images/ActivityPub-logo.svg
        val left = remember {
            PathParser().parsePathString("M10.91,4.44 0,10.74 0,13.26 8.73,8.22 8.73,18.30 10.91,19.56ZM6.55,12 2.18,14.52 6.55,17.04Z").toPath()
        }
        val right = remember {
            PathParser().parsePathString("M13.09,4.44 24,10.74 24,13.26 13.09,19.56 13.09,17.04 21.82,12 13.09,6.96ZM13.09,9.48 17.45,12 13.09,14.52Z").toPath()
        }
        Canvas(Modifier.size(AndroidControlSize.icon)) {
            scale(size.width / 24f, size.height / 24f, pivot = Offset.Zero) {
                drawPath(left, if (enabled) Color(0xff6d6d6d) else colors.secondary)
                drawPath(right, if (enabled) Color(0xfff1007e) else colors.secondary)
            }
        }
    }
}

@Composable
fun AttachmentDownloadDialog(
    name: String, size: String?, colors: AndroidColors, cancel: () -> Unit, download: () -> Unit,
) {
    ZooDialog(
        colors, onDismissRequest = cancel,
        title = {
            Text(androidLabel("attachments.downloadShort", "ダウンロード"), fontWeight = AndroidWeights.emphasis)
        },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Text(name, color = colors.foreground, fontSize = entryTextSize)
                size?.let { Text(it, color = colors.secondary) }
            }
        },
        confirmButton = {
            DialogAction(androidLabel("attachments.downloadShort", "ダウンロード"), UiIcon.Download, click = download)
        },
        dismissButton = {
            DialogAction(androidLabel("common.cancel", "キャンセル"), UiIcon.Close, click = cancel)
        },
    )
}
