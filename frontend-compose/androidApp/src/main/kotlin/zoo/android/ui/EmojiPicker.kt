package zoo.android.ui

import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.grid.GridItemSpan
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.paneTitle
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

internal data class EmojiChoice(
    val value: String, val glyph: String, val name: String,
    val image: String? = null, val keywords: String = "", val category: String = "",
    val localizedName: String = "",
)

internal class KitchenChoices(
    val components: List<EmojiChoice>,
    val combinations: (EmojiChoice) -> List<EmojiChoice>,
)

internal fun kitchenComponentCode(value: String) =
    value.lowercase().split('-').map { it.trimStart('0').ifEmpty { "0" } }.filterNot { it == "fe0f" }.joinToString("-")

/** 2つの絵文字の組み合わせ（順不同）。カタログに無ければ null。 */
internal fun KitchenChoices.combination(first: EmojiChoice, second: EmojiChoice): EmojiChoice? {
    val key = "kitchen:" + listOf(first.value, second.value).map(::kitchenComponentCode).sorted().joinToString("_")
    return combinations(first).firstOrNull { it.value == key }
}

/**
 * Keeps only the choices matching every word of [query]. With a query, ranks (lower first):
 * 0 exact name, 1 name prefix, 2 name substring (including the localized name), then
 * 3 exact / 4 prefix / 5 substring over the
 * keywords, and 6 anything else (e.g. the glyph). Shorter names first within a rank, then the
 * original order. An empty query keeps the original order.
 */
internal fun rankEmojiChoices(choices: List<EmojiChoice>, query: String): List<EmojiChoice> {
    val words = query.trim().replace('_', ' ').split(Regex("\\s+")).filter { it.isNotEmpty() }
    if (words.isEmpty()) return choices
    val whole = words.joinToString(" ")
    return choices.withIndex().mapNotNull { (index, choice) ->
        val names = listOf(choice.name, choice.localizedName).map { it.replace('_', ' ').trim(':', ' ') }
        val searchable = "${choice.name} ${choice.localizedName} ${choice.glyph} ${choice.keywords.replace('_', ' ')}"
        if (!words.all { searchable.contains(it, ignoreCase = true) }) return@mapNotNull null
        val keywords = choice.keywords.replace('_', ' ').split(',', ' ').filter { it.isNotEmpty() }
        val rank = when {
            names.any { it.equals(whole, ignoreCase = true) } -> 0
            names.any { it.startsWith(whole, ignoreCase = true) } -> 1
            names.any { it.contains(whole, ignoreCase = true) } -> 2
            keywords.any { it.equals(whole, ignoreCase = true) } -> 3
            keywords.any { it.startsWith(whole, ignoreCase = true) } -> 4
            keywords.any { it.contains(whole, ignoreCase = true) } -> 5
            else -> 6
        }
        Triple(rank, choice.name.length, index) to choice
    }.sortedWith(compareBy({ it.first.first }, { it.first.second }, { it.first.third })).map { it.second }
}

private enum class EmojiTab(val title: String) {
    Unicode("絵文字"), Custom("カスタム"), Kitchen("Emoji Kitchen"),
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun EmojiPicker(
    title: String,
    colors: AndroidColors,
    unicode: List<EmojiChoice>,
    custom: List<EmojiChoice>,
    recent: List<String> = emptyList(),
    recentCategory: String = "最近使った絵文字",
    customLoading: Boolean = false,
    customError: Boolean = false,
    retryCustom: (() -> Unit)? = null,
    loadKitchen: suspend () -> KitchenChoices?,
    loadImage: suspend (String) -> ImageBitmap?,
    dismiss: () -> Unit,
    prefetchCustomImages: suspend (List<String>) -> Unit = {},
    select: (EmojiChoice) -> Unit,
) {
    var tab by remember { mutableStateOf(EmojiTab.Unicode) }
    var query by remember { mutableStateOf("") }
    var prefetchCustom by remember { mutableStateOf(false) }
    val prefetch by rememberUpdatedState(prefetchCustomImages)
    val customImageUrls = remember(custom) { custom.mapNotNull { it.image }.distinct() }
    LaunchedEffect(prefetchCustom, customImageUrls) {
        if (prefetchCustom && customImageUrls.isNotEmpty()) prefetch(customImageUrls)
    }
    var kitchen by remember { mutableStateOf<KitchenChoices?>(null) }
    var kitchenFailed by remember { mutableStateOf(false) }
    var attempt by remember { mutableIntStateOf(0) }
    LaunchedEffect(tab, attempt) {
        if (tab == EmojiTab.Kitchen && kitchen == null) {
            kitchenFailed = false
            kitchen = try { loadKitchen() } catch (e: kotlinx.coroutines.CancellationException) { throw e } catch (_: Exception) { null }
            kitchenFailed = kitchen == null
        }
    }
    val recentUnicode = remember(recent, unicode) {
        val catalog = unicode.associateBy { it.value }
        recent.mapNotNull(catalog::get)
    }
    val choices = remember(tab, unicode, custom, recentUnicode) {
        when (tab) {
            EmojiTab.Unicode -> (recentUnicode + unicode)
                .distinctBy { it.value }
            EmojiTab.Custom -> custom
            EmojiTab.Kitchen -> emptyList()
        }
    }
    val filtered = remember(choices, query) { rankEmojiChoices(choices, query) }
    val sections = remember(filtered, tab, query, unicode, recentUnicode, recentCategory) {
        when {
            tab == EmojiTab.Unicode && query.isNotBlank() -> {
                val matchesByCategory = filtered.groupBy { it.category }
                unicode.map { it.category }.distinct().mapNotNull { category ->
                    matchesByCategory[category]?.let { category to it }
                }
            }
            query.isNotBlank() -> listOf("" to filtered)
            tab == EmojiTab.Unicode -> buildList {
                if (recentUnicode.isNotEmpty()) add(recentCategory to recentUnicode)
                addAll(unicode.groupBy { it.category }.toList())
            }
            else -> filtered.groupBy { it.category }.toList()
        }
    }
    ActionSheet(colors, dismiss, Modifier.semantics { paneTitle = title }, maxWidth = Dp.Unspecified,
        handleModifier = Modifier.testTag("emoji-sheet-handle")) {
        Column(Modifier.fillMaxWidth().fillMaxHeight().imePadding().padding(horizontal = 16.dp)) {
            PrimaryTabRow(
                selectedTabIndex = tab.ordinal, containerColor = colors.background, contentColor = colors.foreground,
                indicator = {
                    TabRowDefaults.PrimaryIndicator(Modifier.tabIndicatorOffset(tab.ordinal, matchContentSize = true),
                        color = colors.accent)
                },
            ) {
                EmojiTab.entries.forEach { choice ->
                    Tab(selected = choice == tab, onClick = {
                        if (choice == EmojiTab.Custom) prefetchCustom = true
                        tab = choice
                        query = ""
                    },
                        text = { Text(choice.title, fontSize = 14.sp, maxLines = 1) }, selectedContentColor = colors.foreground, unselectedContentColor = colors.secondary)
                }
            }
            if (tab == EmojiTab.Kitchen) {
                KitchenPane(colors, kitchen, kitchenFailed, loadImage, { attempt++ }, select)
                return@Column
            }
            SearchInput(query, { query = it }, "絵文字を検索", colors,
                Modifier.padding(vertical = 8.dp).testTag("emoji-search"))
            if (filtered.isEmpty()) {
                val message = when {
                    tab == EmojiTab.Custom && customLoading -> "絵文字を読み込み中"
                    tab == EmojiTab.Custom && customError -> "カスタム絵文字の読み込みに失敗しました"
                    query.isNotBlank() -> "一致する絵文字がありません"
                    else -> "選べる絵文字がありません"
                }
                Text(message, Modifier.padding(vertical = 20.dp), color = colors.secondary)
                if (tab == EmojiTab.Custom && customError && retryCustom != null) TextAction("再試行", colors, icon = UiIcon.Refresh, click = retryCustom)
            } else key(tab, query) {
                LazyVerticalGrid(GridCells.Adaptive(AndroidControlSize.target), Modifier.weight(1f, fill = false),
                    contentPadding = PaddingValues(bottom = 16.dp)) {
                    sections.forEachIndexed { index, (category, section) ->
                        if (category.isNotEmpty()) {
                            item(key = "category:$index:$category", span = { GridItemSpan(maxLineSpan) }) {
                                Text(category, Modifier.padding(top = 12.dp, bottom = 4.dp)
                                    .semantics { heading() }, color = colors.secondary,
                                    style = MaterialTheme.typography.titleSmall)
                            }
                        }
                        items(section, key = { "emoji:$index:${it.value}" }) { choice ->
                            TooltipBox(
                                positionProvider = TooltipDefaults.rememberPlainTooltipPositionProvider(),
                                tooltip = { PlainTooltip { Text(choice.name) } },
                                state = rememberTooltipState(),
                            ) {
                                Box(Modifier.fillMaxWidth().height(AndroidControlSize.target).clickable(role = Role.Button) {
                                    select(choice)
                                }.semantics { contentDescription = choice.name }, contentAlignment = Alignment.Center) {
                                    val image by produceState<ImageBitmap?>(null, choice.image) {
                                        value = choice.image?.let { loadImage(it) }
                                    }
                                    val bitmap = image
                                    if (bitmap != null) Image(bitmap, null, Modifier.size(32.dp))
                                    else if (choice.glyph.isNotBlank()) Text(choice.glyph, color = colors.foreground, fontSize = 24.sp)
                                    else Text(choice.name, color = colors.foreground, fontSize = 10.sp, maxLines = 1)
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

private enum class KitchenSlot { First, Second }

private sealed interface KitchenPreview {
    data object Loading : KitchenPreview
    data object Failed : KitchenPreview
    data class Loaded(val image: ImageBitmap) : KitchenPreview
}

/** Web の EmojiKitchenPicker と同じ、2つの選択・1枚のプレビュー・追加ボタンの構成。 */
@Composable
private fun KitchenPane(
    colors: AndroidColors,
    kitchen: KitchenChoices?,
    failed: Boolean,
    loadImage: suspend (String) -> ImageBitmap?,
    retry: () -> Unit,
    select: (EmojiChoice) -> Unit,
) {
    var left by remember(kitchen) { mutableStateOf(kitchen?.components?.firstOrNull { it.value == "1f600" }) }
    var right by remember(kitchen) { mutableStateOf(kitchen?.components?.firstOrNull { it.value == "1f431" }) }
    var picking by remember { mutableStateOf<KitchenSlot?>(null) }
    var query by remember { mutableStateOf("") }
    val combination = remember(kitchen, left, right) {
        val a = left
        val b = right
        if (kitchen != null && a != null && b != null) kitchen.combination(a, b) else null
    }
    val preview by produceState<KitchenPreview>(KitchenPreview.Loading, combination?.image) {
        val url = combination?.image ?: return@produceState
        value = KitchenPreview.Loading
        value = loadImage(url)?.let { KitchenPreview.Loaded(it) } ?: KitchenPreview.Failed
    }
    Column(Modifier.fillMaxWidth().padding(top = 8.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            KitchenSlot.entries.forEach { slot ->
                val choice = if (slot == KitchenSlot.First) left else right
                val label = if (slot == KitchenSlot.First) "1つ目の絵文字" else "2つ目の絵文字"
                KitchenSelector(label, choice, picking == slot, kitchen != null, colors, Modifier.weight(1f)) {
                    picking = if (picking == slot) null else slot
                    query = ""
                }
            }
        }
        val slot = picking
        if (kitchen != null && slot != null) {
            SearchInput(query, { query = it }, "絵文字を検索", colors, Modifier.testTag("emoji-search"))
            val matches = remember(kitchen, query) { rankEmojiChoices(kitchen.components, query) }
            if (matches.isEmpty()) Text("一致する絵文字がありません", Modifier.padding(vertical = 8.dp), color = colors.secondary)
            else key(slot, query) {
                LazyVerticalGrid(GridCells.Adaptive(AndroidControlSize.target),
                    Modifier.heightIn(max = AndroidControlSize.kitchenChoiceListHeight),
                    contentPadding = PaddingValues(bottom = 8.dp)) {
                    items(matches, key = { "kitchen:${it.value}" }) { choice ->
                        Box(Modifier.fillMaxWidth().height(AndroidControlSize.target).clickable(role = Role.Button) {
                            if (slot == KitchenSlot.First) left = choice else right = choice
                            picking = null
                            query = ""
                        }.semantics { contentDescription = choice.name }, contentAlignment = Alignment.Center) {
                            Text(choice.glyph, color = colors.foreground, fontSize = 24.sp)
                        }
                    }
                }
            }
        } else {
            Column(
                Modifier.fillMaxWidth().height(AndroidControlSize.kitchenPreviewHeight).testTag("kitchen-preview")
                    .border(1.dp, colors.inputBoundary, RoundedCornerShape(14.dp))
                    .semantics { liveRegion = LiveRegionMode.Polite },
                verticalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterVertically),
                horizontalAlignment = Alignment.CenterHorizontally,
            ) {
                when {
                    kitchen == null && failed -> {
                        Text("絵文字の一覧を読み込めませんでした。", color = colors.unread)
                        TextAction("再試行", colors, icon = UiIcon.Refresh, click = retry)
                    }
                    kitchen == null -> Text("絵文字を読み込み中…", color = colors.secondary)
                    combination?.image == null -> {
                        Text(left?.glyph.orEmpty() + right?.glyph.orEmpty(), fontSize = 40.sp)
                        Text("この組み合わせは未対応です。", color = colors.secondary, fontSize = 12.sp)
                    }
                    else -> when (val state = preview) {
                        KitchenPreview.Loading -> Text("プレビューを読み込み中…", color = colors.secondary, fontSize = 12.sp)
                        KitchenPreview.Failed -> Text("画像を読み込めませんでした。別の組み合わせをお試しください。",
                            Modifier.padding(horizontal = 16.dp), color = colors.unread, fontSize = 12.sp)
                        is KitchenPreview.Loaded -> Image(state.image, "組み合わせのプレビュー",
                            Modifier.size(AndroidControlSize.kitchenPreviewImage))
                    }
                }
            }
            TextAction("この組み合わせを追加", colors, enabled = preview is KitchenPreview.Loaded && combination?.image != null,
                modifier = Modifier.fillMaxWidth()) { combination?.let(select) }
            Text("Emoji Kitchenの画像はGoogleから読み込みます。", color = colors.secondary, fontSize = 12.sp)
        }
    }
}

@Composable
private fun KitchenSelector(
    label: String, choice: EmojiChoice?, active: Boolean, enabled: Boolean, colors: AndroidColors,
    modifier: Modifier, click: () -> Unit,
) {
    Column(modifier, verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Text(label, color = colors.secondary, fontSize = 12.sp)
        Row(
            Modifier.fillMaxWidth().heightIn(min = AndroidControlSize.target)
                .background(colors.inputSurface, RoundedCornerShape(14.dp))
                .border(if (active) 2.dp else 0.dp, if (active) colors.accent else Color.Transparent, RoundedCornerShape(14.dp))
                .clickable(enabled = enabled, role = Role.Button, onClick = click)
                .semantics { contentDescription = label + (choice?.let { "：" + it.name } ?: "") }
                .padding(horizontal = 12.dp),
            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Text(choice?.glyph.orEmpty(), fontSize = 24.sp)
            Text(choice?.name.orEmpty(), Modifier.weight(1f), color = colors.foreground, fontSize = 14.sp, maxLines = 1,
                overflow = TextOverflow.Ellipsis)
        }
    }
}
