package zoo.android.ui

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.ui.platform.testTag
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Badge
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.LocalContentColor
import androidx.compose.material3.LocalTextStyle
import androidx.compose.material3.ProvideTextStyle
import androidx.compose.material3.Text
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.Composable
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.intl.Locale
import androidx.compose.ui.text.intl.LocaleList
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

internal val LocalHeaderVisibility = staticCompositionLocalOf<(Boolean) -> Unit> { {} }

val LocalAndroidTranslation = staticCompositionLocalOf<(String, Array<out Pair<String, String>>) -> String> {
    { key, _ -> key }
}

@Composable
fun androidLabel(key: String, fallback: String, vararg args: Pair<String, String>): String =
    LocalAndroidTranslation.current(key, args).takeUnless { it == key } ?: fallback

enum class TopPage(val title: String, val icon: UiIcon, val translationKey: String) {
    Home("ホーム", UiIcon.Home, "home.title"),
    Channels("チャンネル", UiIcon.Channels, "channels.title"),
    Search("検索", UiIcon.TextSearch, "globalSearch.openNav"),
    Notifications("通知", UiIcon.Bell, "notifications.title"),
    Bubble("Bubble", UiIcon.Bubble, "bubbleChat.title"),
    Settings("設定", UiIcon.Settings, "settings.navTitle"),
}

val LocalUnreadNotificationCount = compositionLocalOf<@Composable () -> Int> { { 0 } }

/** ナビゲーションに出すタブ。 */
@Composable
internal fun navigationPages(): List<TopPage> =
    LocalNavigationTabs.current.visible()

class AndroidColors(internal val dark: Boolean) {
    val background = if (dark) Color.Black else Color.White
    val foreground = if (dark) Color(0xfffaf9f7) else Color(0xff191816)
    val readConversationName = if (dark) Color(0xff93928e) else foreground
    val unreadConversationName = if (dark) Color.White else foreground
    val secondary = if (dark) Color(0xffaaa79b) else Color(0xff66635a)
    val quietSurface = if (dark) Color(0xff181712) else Color(0xfff7f5eb)
    val sheetSurface = if (dark) quietSurface else background
    val sheetControlBoundary = if (dark) Color(0xff707070) else Color(0xff888888)
    val headerLight = if (dark) Color(0xff282103) else Color(0xfffff0b9)
    val inputSurface = if (dark) Color(0xff151515) else Color(0xfff7f7f7)
    val inputText = if (dark) Color(0xfff5f5f5) else Color(0xff202020)
    val inputHint = if (dark) Color(0xffa6a6a6) else Color(0xff616161)
    val inputBoundary = if (dark) Color(0xff363636) else Color(0xffdedede)
    val settingsBackground = if (dark) background else Color(0xfff3f3f3)
    val settingsSurface = if (dark) Color(0xff202020) else background
    val settingsIconSurface = if (dark) Color(0xff363636) else Color(0xffededed)
    val audioProcessingSheetSurface = if (dark) sheetSurface else settingsBackground
    val audioProcessingSheetCard = if (dark) settingsIconSurface else settingsSurface
    val reactionUnselectedSurface = if (dark) inputSurface else background
    val reactionSelectedBoundary = if (dark) Color(0xffffd45a) else Color(0xff806100)
    val renote = if (dark) Color(0xff52d9a1) else Color(0xff007747)
    val destructive = if (dark) Color(0xffff9494) else Color(0xffb91c1c)
    val unread = destructive
    val accent = Color(0xffffd400)
    val mentionBackground = if (dark) Color(0xff303030) else Color(0xfffff6cc)
    val suggestionSelected = if (dark) Color(0xff2e2e2e) else Color(0xfffffbe8)
    val messageMention = if (dark) Color(0xffffc033) else Color(0xffac6100)
    val messageMentionBackground = if (dark) Color(0xff2d2313) else Color(0xfffff6e0)
    val link = if (dark) Color(0xff91baff) else Color(0xff1d4ed8)
    val messageTarget = if (dark) Color(0xff6ea8ff) else Color(0xff3b82f6)
    /** Search terms in results (Web's `--highlight`): a paler yellow than [accent], readable on both themes. */
    val searchHighlight = if (dark) Color(0xff5c4a00) else Color(0xffffe680)
    val searchHighlightText = if (dark) Color.White else Color.Black
}

internal val entryTextSize = 16.sp
internal val entryLineHeight = 24.sp
internal val metadataTextSize = 12.sp

object AndroidWeights {
    val body = FontWeight.Normal
    val label = FontWeight.Medium
    val userName = FontWeight.Medium
    val entryAuthor = FontWeight.SemiBold
    val emphasis = FontWeight.SemiBold
    val unreadConversation = FontWeight.Bold
}

@Composable
fun StartupNavigation(
    page: TopPage?,
    dark: Boolean,
    language: String,
    onSelect: (TopPage) -> Unit,
    label: (String, Array<out Pair<String, String>>) -> String,
    /** 幅の広い画面のナビゲーションレールで選択中にする項目。 */
    section: TopPage? = page,
    /** 幅の広い画面でナビゲーションレールを出すか（接続先の設定では出さない）。 */
    allowRail: Boolean = true,
    homeHeader: CollapsingHeaderState? = null,
    unreadNotificationCount: Int = 0,
    cachedLinkPreviews: Map<String, zoo.PreviewData?> = emptyMap(),
    restoreLinkPreview: (suspend (String) -> Unit)? = null,
    settingsSurface: Boolean = page == TopPage.Settings,
    content: @Composable ColumnScope.(AndroidColors) -> Unit,
) {
    CompositionLocalProvider(
        LocalAndroidTranslation provides label,
        LocalUnreadNotificationCount provides { unreadNotificationCount },
        LocalSavedLinkPreviews provides cachedLinkPreviews,
        LocalRestoreLinkPreview provides restoreLinkPreview,
    ) {
        AndroidShell(page, dark, onSelect, language, section = section, allowRail = allowRail, homeHeader = homeHeader,
            settingsSurface = settingsSurface, screen = content)
    }
}

/**
 * 本文の文字スタイル（SansSerif と、表示言語の localeList）を渡す。localeList で、共通する漢字の字形と
 * フォントのフォールバックを表示言語に合わせる（`docs/android-design.md` の「フォントと言語」）。
 * [AndroidShell] と、MainActivity の外で描く画面（ロック画面の着信）で共通に使う。null なら端末の言語。
 */
@Composable
internal fun ProvideAppTextStyle(language: String?, content: @Composable () -> Unit) {
    val locale = when (language) {
        null -> Locale.current
        "yue" -> Locale("yue-Hant-HK")
        else -> Locale(language)
    }
    ProvideTextStyle(MaterialTheme.typography.bodyLarge.copy(
        fontFamily = FontFamily.SansSerif,
        localeList = LocaleList(locale),
    ), content)
}

@Composable
fun AndroidShell(
    selected: TopPage?,
    dark: Boolean,
    onSelect: (TopPage) -> Unit,
    language: String? = null,
    /** 幅の広い画面のナビゲーションレールで選択中にする項目（子画面では親のトップ）。 */
    section: TopPage? = selected,
    /** 幅の広い画面でナビゲーションレールを出すか（全画面のプレビューなどでは出さない）。 */
    allowRail: Boolean = true,
    tintedHeader: Boolean = true,
    homeHeader: CollapsingHeaderState? = null,
    headerKey: String? = null,
    settingsSurface: Boolean = false,
    screen: @Composable ColumnScope.(AndroidColors) -> Unit,
) {
    val colors = remember(dark) { AndroidColors(dark) }
    val headerVisible = remember(homeHeader, headerKey) { mutableStateOf(homeHeader?.visible ?: true) }
    val reportHeader = remember(headerVisible) { { visible: Boolean -> headerVisible.value = visible } }
    val background = if (selected == TopPage.Notifications) {
        val statusBar = WindowInsets.statusBars.asPaddingValues().calculateTopPadding()
        val fadeHeight = with(LocalDensity.current) { (statusBar + 144.dp).toPx() }
        Brush.verticalGradient(listOf(colors.headerLight, colors.background), endY = fadeHeight)
    } else null
    val scheme = remember(colors) {
        (if (dark) darkColorScheme() else lightColorScheme()).copy(
            primary = colors.accent,
            onPrimary = Color.Black,
            primaryContainer = colors.headerLight,
            onPrimaryContainer = colors.foreground,
            background = colors.background,
            surface = colors.background,
            onSurface = colors.foreground,
            surfaceVariant = colors.quietSurface,
            onSurfaceVariant = colors.secondary,
            outline = colors.inputHint,
            outlineVariant = colors.inputBoundary,
        )
    }
    MaterialTheme(colorScheme = scheme) {
        val surface = if (settingsSurface) colors.settingsBackground else colors.background
        ProvideAppTextStyle(language) {
            BoxWithConstraints(Modifier.fillMaxSize()) {
            // 幅の広い画面（タブレット・開いた折りたたみ端末）では、下部のナビゲーションの代わりに左のレールを
            // 常に出す（iPad の左の列と同じ）。子画面でも親のトップを選択中にする。
            val rail = allowRail && maxWidth >= AndroidLayout.railMinWidth
            Column(Modifier.fillMaxSize()
                .then(if (background != null) Modifier.background(background) else Modifier.background(surface))
            ) {
                Spacer(Modifier.fillMaxWidth().windowInsetsTopHeight(WindowInsets.safeDrawing)
                    .then(if (background == null) Modifier.background(
                        if (!settingsSurface && tintedHeader && headerVisible.value) colors.headerLight else surface
                    ) else Modifier))
                Row(Modifier.fillMaxSize().consumeWindowInsets(WindowInsets.safeDrawing.only(WindowInsetsSides.Top)).windowInsetsPadding(WindowInsets.safeDrawing.only(
                    WindowInsetsSides.Horizontal + WindowInsetsSides.Bottom))) {
                if (rail) NavigationRailColumn(section, colors, onSelect)
                Column(Modifier.weight(1f).fillMaxHeight()) {
                CompositionLocalProvider(
                    LocalHeaderVisibility provides reportHeader,
                    // Material の波紋は LocalContentColor を基準にする。独自の背景にもテーマの前景色を渡す。
                    LocalContentColor provides colors.foreground,
                ) {
                    Column(Modifier.weight(1f).fillMaxWidth()) { screen(colors) }
                }
                if (selected != null && !rail) BottomNavigationRow(selected, colors, onSelect)
                }
                }
            }
            }
        }
    }
}

@Composable
internal fun BottomNavigationRow(selected: TopPage, colors: AndroidColors, onSelect: (TopPage) -> Unit) {
    BoxWithConstraints(Modifier.fillMaxWidth()) {
        // タブは同じ幅に分ける。文字の大きさは、すべてのタブの名前が入る大きさにそろえる。
        val pages = navigationPages()
        val labelFit = rememberNavigationLabelFit(maxWidth / pages.size)
        Row(Modifier.fillMaxWidth().background(colors.quietSurface).selectableGroup()) {
            for (page in pages) {
                val active = page == selected
                Column(
                    Modifier.weight(1f).heightIn(min = AndroidControlSize.navigationHeight)
                        .selectable(active, role = Role.Tab) { onSelect(page) },
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.Center,
                ) {
                    NavigationIcon(page, active, colors)
                    NavigationLabel(androidLabel(page.translationKey, page.title), active, colors, labelFit)
                }
            }
        }
    }
}

/** 幅の広い画面の基準（Material のウィンドウサイズクラスの medium と expanded）。 */
object AndroidLayout {
    /** これ以上の幅で、下部のナビゲーションを左のレールにする。 */
    val railMinWidth = 600.dp
    /** レールを除いた幅がこれ以上で、チャンネル一覧と会話を並べる（ウィンドウ幅 840dp − レール 80dp）。 */
    val listDetailMinWidth = 760.dp
    val railWidth = 80.dp
    val listPaneWidth = 320.dp
}

@Composable
private fun NavigationRailColumn(section: TopPage?, colors: AndroidColors, onSelect: (TopPage) -> Unit) {
    Column(
        // 横向きのスマートフォンなど高さが足りないときも、すべてのタブに届くよう縦にスクロールできるようにする。
        Modifier.width(AndroidLayout.railWidth).fillMaxHeight().background(colors.quietSurface)
            .verticalScroll(androidx.compose.foundation.rememberScrollState())
            .padding(vertical = 12.dp).selectableGroup().testTag("navigation-rail"),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        ZooBadge(colors, Modifier.padding(bottom = 12.dp).size(32.dp))
        val labelFit = rememberNavigationLabelFit(AndroidLayout.railWidth)
        for (page in navigationPages()) {
            val active = page == section
            Column(
                Modifier.fillMaxWidth().heightIn(min = AndroidControlSize.navigationHeight)
                    .selectable(active, role = Role.Tab) { onSelect(page) },
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.Center,
            ) {
                NavigationIcon(page, active, colors)
                NavigationLabel(androidLabel(page.translationKey, page.title), active, colors, labelFit)
            }
        }
    }
}

@Composable
private fun NavigationIcon(page: TopPage, active: Boolean, colors: AndroidColors) {
    Box(
        Modifier.background(if (active) colors.headerLight else Color.Transparent, CircleShape)
            .size(width = AndroidControlSize.target, height = AndroidControlSize.navigationIndicatorHeight),
        contentAlignment = Alignment.Center,
    ) {
        UiGlyph(page.icon, if (active) colors.foreground else colors.secondary)
        if (page != TopPage.Notifications) return@Box
        val count = LocalUnreadNotificationCount.current()
        if (count <= 0) return@Box
        val description = androidLabel(zoo.pluralKey("notifications.unread", count), "未読通知 $count 件",
            "count" to count.toString())
        Badge(
            modifier = Modifier.align(Alignment.TopEnd)
                .offset(x = AndroidControlSize.navigationBadgeOffset, y = -AndroidControlSize.navigationBadgeOffset)
                .clearAndSetSemantics { contentDescription = description },
            containerColor = colors.unread,
            contentColor = colors.background,
        ) {
            // 文字を拡大しても「99+」がベルを覆わないよう、バッジ内だけ倍率を抑える。
            val density = LocalDensity.current
            CompositionLocalProvider(LocalDensity provides Density(density.density, density.fontScale.coerceAtMost(1.2f))) {
                Text(if (count > 99) "99+" else count.toString(), maxLines = 1)
            }
        }
    }
}

/** タブの名前の左右の余白。 */
private val navigationLabelPadding = 2.dp
private val navigationLabelMaxSize = 11.sp
private val navigationLabelMinSize = 8.sp

/**
 * 下のタブ（または左のレール）の名前の大きさ。[fontSize] はすべてのタブで共通にし、[wrap] の名前だけを折り返す。
 */
internal class NavigationLabelFit(val fontSize: TextUnit, val wrap: Set<String>)

/**
 * タブの名前の文字の形。文字の形を表示言語に合わせるため、外側の LocalTextStyle（localeList を持つ）を引き継ぐ。
 * 行の高さと字間は本文用の値を持ち込まず、指定なしに戻す。折り返すときは単語の区切りで改行し、長い単語はハイフンで分ける。
 */
@Composable
private fun navigationLabelStyle() = LocalTextStyle.current.copy(
    textAlign = androidx.compose.ui.text.style.TextAlign.Center,
    lineHeight = TextUnit.Unspecified,
    letterSpacing = TextUnit.Unspecified,
    lineBreak = androidx.compose.ui.text.style.LineBreak.Heading,
    hyphens = androidx.compose.ui.text.style.Hyphens.Auto,
)

/**
 * 1 つのタブの幅 [tabWidth] に対して、すべてのタブの名前が 1 行に入る最も大きい文字（11sp から 0.5sp ずつ 8sp まで）を選ぶ。
 * タブごとに大きさが変わると不ぞろいに見えるので、全体を最も小さく済む名前に合わせる。文字倍率が大きく 8sp でも
 * 1 行に入らない名前は、8sp のまま折り返して全文を出す（末尾を切らない）。選択中の太さで測り、選択を変えても大きさを変えない。
 */
@Composable
private fun rememberNavigationLabelFit(tabWidth: androidx.compose.ui.unit.Dp): NavigationLabelFit {
    val labels = navigationPages().map { androidLabel(it.translationKey, it.title) }
    val style = navigationLabelStyle().copy(fontWeight = AndroidWeights.label)
    val measurer = androidx.compose.ui.text.rememberTextMeasurer()
    val density = androidx.compose.ui.platform.LocalDensity.current
    // 余白を引き、行の幅の丸めで 1 行に入らなくならないよう 1px の余裕を持たせる。
    val width = with(density) { (tabWidth - navigationLabelPadding * 2).roundToPx() - 1 }.coerceAtLeast(1)
    return remember(labels, style, width, density) {
        fun fits(text: String, size: TextUnit) = !measurer.measure(text, style.copy(fontSize = size), maxLines = 1,
            constraints = androidx.compose.ui.unit.Constraints(maxWidth = width), density = density).hasVisualOverflow
        val steps = generateSequence(navigationLabelMaxSize.value) { it - 0.5f }
            .takeWhile { it >= navigationLabelMinSize.value }.map { it.sp }
        val size = steps.firstOrNull { size -> labels.all { fits(it, size) } }
        if (size != null) NavigationLabelFit(size, emptySet())
        else NavigationLabelFit(navigationLabelMinSize, labels.filterNot { fits(it, navigationLabelMinSize) }.toSet())
    }
}

/** タブの名前。大きさは [fit] でタブ全体にそろえ、[NavigationLabelFit.wrap] の名前だけを折り返す。 */
@Composable
private fun NavigationLabel(text: String, active: Boolean, colors: AndroidColors, fit: NavigationLabelFit) {
    val wrap = text in fit.wrap
    androidx.compose.foundation.text.BasicText(
        text, Modifier.padding(horizontal = navigationLabelPadding),
        style = navigationLabelStyle().copy(color = if (active) colors.foreground else colors.secondary,
            fontWeight = if (active) AndroidWeights.label else AndroidWeights.body, fontSize = fit.fontSize),
        // 1 行の名前も softWrap にする（false だと中央ぞろえの配置の幅が広がり、はみ出しの判定が狂う）。行数は maxLines で決める。
        maxLines = if (wrap) Int.MAX_VALUE else 1,
    )
}

class PageHeaderPalette(val background: Color) {
    val foreground: Color
        get() {
            val luminance = background.luminance() + 0.05
            return if (luminance / 0.05 >= 1.05 / luminance) Color.Black else Color.White
        }
}

@Composable
internal fun TopPageHeader(
    title: String,
    colors: AndroidColors,
    paintBackground: Boolean = true,
    actions: @Composable RowScope.() -> Unit = {},
) {
    PageHeader(title, colors, paintBackground = paintBackground, topLevel = true, actions = actions)
}

@Composable
fun PageHeader(
    title: String,
    colors: AndroidColors,
    description: String? = null,
    onBack: (() -> Unit)? = null,
    onOpen: (() -> Unit)? = null,
    titleWeight: FontWeight = AndroidWeights.emphasis,
    paintBackground: Boolean = true,
    locked: Boolean = false,
    palette: PageHeaderPalette? = null,
    topLevel: Boolean = false,
    expanded: Boolean? = null,
    actions: @Composable RowScope.() -> Unit = {},
) {
    val foreground = palette?.foreground ?: colors.foreground
    val secondary = palette?.foreground ?: colors.secondary
    val background = when {
        !paintBackground -> Modifier
        palette != null -> Modifier.background(palette.background)
        else -> Modifier.background(Brush.verticalGradient(listOf(colors.headerLight, colors.background)))
    }
    Row(
        Modifier.fillMaxWidth()
            .then(background)
            .then(if (topLevel) Modifier.testTag("top-page-header") else Modifier)
            .heightIn(min = PageHeaderDesign.minHeight)
            .padding(start = PageHeaderDesign.inset,
                end = if (topLevel) PageHeaderDesign.actionInset else PageHeaderDesign.inset),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(PageHeaderDesign.gap),
    ) {
        if (onBack != null) {
            UiIconButton(UiIcon.Back, androidLabel("home.back", "戻る"), foreground, onBack)
        } else ZooBadge(colors, Modifier.size(PageHeaderDesign.badge))
        val openSettingsLabel = when (expanded) {
            true -> androidLabel("android.channel.closeQuickPanel", "チャンネルメニューを閉じる")
            false -> androidLabel("android.channel.openQuickPanel", "チャンネルメニューを開く")
            null -> androidLabel("android.channel.openSettings", "チャンネル設定を開く")
        }
        val titleAction = if (onOpen == null) Modifier else Modifier
            .heightIn(min = AndroidControlSize.target)
            .clickable(role = Role.Button, onClickLabel = openSettingsLabel, onClick = onOpen)
        Row(
            Modifier.weight(1f).then(titleAction),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            if (locked) UiGlyph(UiIcon.ChannelLockKeyhole, secondary, iconSize = AndroidControlSize.inlineIcon)
            val encryptedLabel = androidLabel("e2ee.badge", "暗号化")
            Column(Modifier.weight(1f).semantics { if (locked) stateDescription = encryptedLabel }) {
                Text(title, color = foreground, fontSize = if (onOpen == null) PageHeaderDesign.title else 16.sp,
                    lineHeight = if (topLevel) PageHeaderDesign.lineHeight else TextUnit.Unspecified,
                    fontWeight = titleWeight, maxLines = 1, overflow = androidx.compose.ui.text.style.TextOverflow.Ellipsis,
                    autoSize = if (topLevel) {
                        androidx.compose.foundation.text.TextAutoSize.StepBased(minFontSize = PageHeaderDesign.minimumTitle, maxFontSize = PageHeaderDesign.title)
                    } else null)
                if (!description.isNullOrEmpty()) {
                    Text(description, color = secondary, fontSize = 13.sp, maxLines = 1,
                        overflow = androidx.compose.ui.text.style.TextOverflow.Ellipsis)
                }
            }
            if (onOpen != null) Box(Modifier.rotate(if (expanded == true) 180f else 0f)) {
                UiGlyph(if (expanded == null) UiIcon.Next else UiIcon.ExpandMore, secondary,
                    iconSize = AndroidControlSize.inlineIcon)
            }
        }
        // 48dp の操作領域自体に余白があるので、タブ間でボタンの間隔を変えない。
        if (topLevel) Row(verticalAlignment = Alignment.CenterVertically, content = actions) else actions()
    }
}

@Composable
internal fun ZooBadge(colors: AndroidColors, modifier: Modifier = Modifier) {
    androidx.compose.foundation.Image(
        androidx.compose.ui.res.painterResource(works.zli.zoo.shared.R.drawable.zoo_mark), null,
        modifier.background(androidx.compose.ui.res.colorResource(works.zli.zoo.shared.R.color.zoo_brand_yellow), CircleShape),
    )
}
