package zoo.android.ui

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.ui.platform.testTag
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

enum class ShareScope(val key: String, val label: String) {
    All("globalSearch.kinds.all", "すべて"), Channels("channels.title", "チャンネル"), Direct("android.share.scopeDirect", "DM")
}

class ShareDestinationListState internal constructor(private val sheet: ShareSheet) {
    constructor() : this(ShareSheet())

    val list = LazyListState()
    var query by mutableStateOf("")
    var scope by mutableStateOf(ShareScope.All)
    internal var searchShown by mutableStateOf(false)

    @Composable
    internal fun present(
        colors: AndroidColors, dismiss: () -> Unit, keepOpenOnDismiss: Boolean,
        confirmation: Boolean = false,
        content: @Composable ColumnScope.() -> Unit,
    ) {
        sheet.present(colors, dismiss, keepOpenOnDismiss to confirmation) {
            // アカウントが替わったら、入力中の文字や選択、フォーカスを次の候補へ持ち越さない。
            key(this@ShareDestinationListState) { content() }
        }
    }
}

// 一つの共有要求が表示する Dialog は一つ。接続時や転送の確認時にも開き直さない。
internal class ShareSheet {
    val present = movableContentOf {
        colors: AndroidColors, dismiss: () -> Unit, presentation: Pair<Boolean, Boolean>, content: @Composable ColumnScope.() -> Unit ->
        val (keepOpenOnDismiss, confirmation) = presentation
        ActionSheet(colors, dismiss, skipPartial = true, keepOpenOnDismiss = keepOpenOnDismiss) {
            // 一覧に戻るときは同じシートを使うため、Material の戻る操作による縮小を適用しない。
            BackHandler(enabled = keepOpenOnDismiss, onBack = dismiss)
            Column(Modifier.fillMaxWidth().selectionSize().selectionSlide(if (confirmation) 1 else 0), content = content)
        }
    }
}

/**
 * 他のアプリからの共有先とメッセージの転送先を選ぶシート。[AndroidShell] の外で描くので、表示言語 [language] の文字スタイルを
 * ここで渡す（共通する漢字の字形を表示言語に合わせる。null なら端末の言語）。
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ShareDestinationSheet(
    language: String?,
    text: String, imageCount: Int, sections: List<ChannelSection>?, colors: AndroidColors, busy: Boolean, error: String?,
    cancel: () -> Unit, preview: @Composable () -> Unit = {}, allowCancelWhileBusy: Boolean = false,
    state: ShareDestinationListState = remember { ShareDestinationListState() }, allowSelection: Boolean = true,
    forwarding: Boolean = false, allowHome: Boolean = true,
    select: (String?) -> Unit,
) {
    val query = state.query
    // 復元や候補の計算中に短いシートを開くと、検索欄や一覧が画面の外に残ることがある。
    val preparing = sections == null
    val choices = sections.orEmpty()
    val searchable = state.searchShown || choices.sumOf { it.channels.size } > 6
    if (searchable && !state.searchShown) SideEffect { state.searchShown = true }
    val term = query.trim().takeIf { searchable }.orEmpty()
    val hasBothTypes = searchable && choices.any { it.channels.any(ChannelItem::direct) } &&
        choices.any { section -> section.channels.any { !it.direct } }
    val scope = if (hasBothTypes) state.scope else ShareScope.All
    val homeLabel = androidLabel("home.navTitle", "ホーム")
    // ホームへ投稿できる共有内容なら、ホームを非表示タブにしていても共有先に表示する。
    val showHome = allowHome && !forwarding && allowSelection && scope == ShareScope.All && homeLabel.contains(term, ignoreCase = true)
    val matches = remember(choices, term, scope) {
        choices.map { section -> section.copy(channels = section.channels.filter {
            (scope == ShareScope.All || it.direct == (scope == ShareScope.Direct)) &&
                (it.title.contains(term, ignoreCase = true) || it.handle?.contains(term, ignoreCase = true) == true)
        }) }.filter { it.channels.isNotEmpty() }
    }
    val list = state.list
    val canCancel = !busy || allowCancelWhileBusy
    state.present(colors, { if (canCancel) cancel() }, keepOpenOnDismiss = !canCancel) { ProvideAppTextStyle(language) {
        LazyColumn(Modifier.fillMaxWidth().then(if (preparing || searchable) Modifier.fillMaxHeight() else Modifier)
            .imePadding().testTag("share-targets"), state = list, contentPadding = PaddingValues(bottom = 16.dp)) {
            item {
                LoadingHeader(preparing || (busy && !searchable), colors.foreground, Modifier.padding(horizontal = 16.dp)) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Text(if (forwarding) androidLabel("messages.forwardDestinationLabel", "転送先") else androidLabel("android.share.title", "共有先"), Modifier.weight(1f), color = colors.foreground, fontWeight = AndroidWeights.emphasis, fontSize = 22.sp)
                        MaterialIconAction(UiIcon.Close, androidLabel("common.close", "閉じる"), colors.secondary, cancel, enabled = canCancel)
                    }
                    Column(Modifier.fillMaxWidth().padding(vertical = PopupDesign.gap)
                        .background(colors.inputSurface, PopupDesign.previewShape).padding(PopupDesign.gap),
                        verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        preview()
                        if (text.isNotBlank()) Text(text, color = colors.foreground, fontSize = 15.sp, maxLines = 3, overflow = TextOverflow.Ellipsis)
                        if (imageCount > 0) Text(androidLabel("android.share.imageCount", "画像 $imageCount 件", "count" to imageCount.toString()), color = colors.secondary, fontSize = 12.sp)
                    }
                    if (!searchable) {
                        error?.let { Text(it, color = colors.unread, fontSize = 14.sp) }
                    }
                }
            }
            if (searchable) stickyHeader(key = "search") {
                LoadingHeader(busy, colors.foreground, Modifier.fillMaxWidth().background(colors.sheetSurface)) {
                    SearchInput(query, {
                        state.query = it
                        list.requestScrollToItem(1)
                    }, if (forwarding) androidLabel("messages.forwardSearchPlaceholder", "チャンネルまたはメンバーを検索する") else androidLabel("android.share.search", "共有先を検索"), colors, Modifier.padding(horizontal = 16.dp, vertical = 4.dp).testTag("share-search"))
                    if (hasBothTypes) Row(Modifier.horizontalScroll(rememberScrollState()).selectableGroup()
                        .padding(horizontal = PopupDesign.inset),
                        horizontalArrangement = Arrangement.spacedBy(ScopeSelectionDesign.gap)) {
                        ShareScope.entries.forEach { option ->
                            ScopeTab(androidLabel(option.key, option.label), scope == option, colors) {
                                state.scope = option
                                list.requestScrollToItem(1)
                            }
                        }
                    }
                    error?.let { Text(it, Modifier.padding(horizontal = 16.dp), color = colors.unread, fontSize = 14.sp) }
                }
            }
            if (showHome) item("home") {
                ShareTarget(homeLabel, UiIcon.Home, colors, busy) { select(null) }
            }
            for (section in matches) {
                item { Text(section.label, Modifier.padding(start = 16.dp, end = 16.dp, top = 12.dp, bottom = 4.dp), color = colors.secondary, fontSize = 13.sp) }
                items(section.channels, key = { "channel-" + it.id }) {
                    ShareTarget(it.title, if (it.direct) UiIcon.Person else UiIcon.Channels, colors, busy, it.handle, encrypted = it.direct && it.encrypted) { select(it.id) }
                }
            }
            if (forwarding && !preparing && choices.all { it.channels.isEmpty() }) {
                item { Text(androidLabel("messages.forwardNoDestinations", "転送できるチャンネルまたは DM がありません"),
                    Modifier.padding(AndroidControlSize.textInset), color = colors.secondary) }
            } else if (term.isNotEmpty() && matches.isEmpty() && !showHome)
                item { Text(androidLabel("android.share.noMatches", "共有先が見つかりません"), Modifier.padding(horizontal = 16.dp, vertical = 12.dp), color = colors.secondary) }
        }
    } }
}

@Composable
private fun ShareTarget(label: String, icon: UiIcon, colors: AndroidColors, busy: Boolean, handle: String? = null, encrypted: Boolean = false, click: () -> Unit) {
    val openDraftLabel = androidLabel("android.share.openDraft", "下書きを開く")
    val encryptedLabel = androidLabel("e2ee.badge", "暗号化")
    LabeledRow(label, handle?.takeIf { it != label }, colors,
        Modifier.clickable(enabled = !busy, role = Role.Button, onClickLabel = openDraftLabel, onClick = click)
            .semantics { if (encrypted) stateDescription = encryptedLabel },
        leading = {
            Box(Modifier.size(32.dp).background(if (icon == UiIcon.Home) colors.headerLight else colors.inputSurface,
                if (icon == UiIcon.Person) CircleShape else RoundedCornerShape(9.dp)), contentAlignment = Alignment.Center) {
                UiGlyph(icon, colors.foreground, 17.dp)
            }
        }) {
        // 暗号化 DM の印は、名前に混ぜず別のアイコンで出す（平文の DM と見分けるため）。
        if (encrypted) UiGlyph(UiIcon.ChannelLockKeyhole, colors.secondary, AndroidControlSize.inlineIcon)
        UiGlyph(UiIcon.Next, colors.secondary, AndroidControlSize.inlineIcon)
    }
}
