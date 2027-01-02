package zoo.android.ui

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.LocalContentColor
import androidx.compose.material3.ProvideTextStyle
import androidx.compose.material3.Text
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.State
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.Composable
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.lerp
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.intl.Locale
import androidx.compose.ui.text.intl.LocaleList
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

// 画面ごとにヘッダーの通知先が変わっても、退場中の一覧や会話の行まで再構成しない。
internal val LocalHeaderCoverage = compositionLocalOf<(State<Float>) -> Unit> { {} }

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
    /** 在席のランプ（アクティブ）。Web の `--success-solid`。 */
    val presenceActive = if (dark) Color(0xff34d399) else Color(0xff047857)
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
    // 元旦のおみくじ。初日の出の空・和紙・朱印の色（Web の omikuji-* トークンと同じ）。
    val omikujiSky = if (dark) Color(0xff17203a) else Color(0xffffe8c2)
    val omikujiSun = if (dark) Color(0xffffb65c) else Color(0xfff59e3d)
    val omikujiMountain = if (dark) Color(0xff0b1120) else Color(0xffc58f63)
    val omikujiPaper = Color(0xfffffbf2)
    val omikujiPaperForeground = Color(0xff2c1c10)
    val omikujiVermilion = Color(0xffb9382d)
}

val entryTextSize = 16.sp
internal val entryLineHeight = 24.sp
val metadataTextSize = 12.sp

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
fun ProvideAppTextStyle(language: String?, content: @Composable () -> Unit) {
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

/**
 * 端末の設定から言語を読む Material の部品（日付・時刻の選択の月名・曜日・見出し・読み上げの説明など）を、
 * [ProvideAppTextStyle] の表示言語に合わせる。Material は `LocalConfiguration` のロケールと `LocalContext` の
 * リソースを読むので、その 2 つを表示言語に置き換える。表示言語が端末と同じ（または未指定）なら何もしない。
 */
@Composable
fun ProvideAppLocale(content: @Composable () -> Unit) {
    val locales = androidx.compose.material3.LocalTextStyle.current.localeList
    val base = androidx.compose.ui.platform.LocalConfiguration.current
    val locale = locales?.takeUnless { it.isEmpty() }?.let { java.util.Locale.forLanguageTag(it[0].toLanguageTag()) }
    if (locale == null || locale == base.locales[0]) return content()
    val context = androidx.compose.ui.platform.LocalContext.current
    val configuration = remember(base, locale) { android.content.res.Configuration(base).apply { setLocale(locale) } }
    // Activity への親の連なりを保つため、設定だけを差し替えた ContextThemeWrapper にする。
    val localized = remember(context, configuration) {
        android.view.ContextThemeWrapper(context, 0).apply { applyOverrideConfiguration(configuration) }
    }
    CompositionLocalProvider(
        androidx.compose.ui.platform.LocalConfiguration provides configuration,
        androidx.compose.ui.platform.LocalContext provides localized,
        content = content,
    )
}

/**
 * アプリの配色を Material の配色にしたもの。[AndroidShell] と、その外で描く Material の部品（ステータスの編集シートの
 * 日付・時刻の選択など）で共通に使う。未指定の文字色（日付・曜日・見出しなど）も、この配色の明暗に合わせる。
 * `MaterialTheme` は文字スタイルを置き換えるので、[ProvideAppTextStyle] の外側で渡す。
 */
fun appColorScheme(colors: AndroidColors): androidx.compose.material3.ColorScheme =
    (if (colors.dark) darkColorScheme() else lightColorScheme()).copy(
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
    /** 一覧の下部タブをペイン内で描く場合にも、下端の面を合わせる。 */
    hasBottomBar: Boolean = selected != null,
    screen: @Composable ColumnScope.(AndroidColors) -> Unit,
) {
    val colors = remember(dark) { AndroidColors(dark) }
    val headerCoverage = remember(homeHeader, headerKey) { mutableStateOf<State<Float>?>(null) }
    val reportHeader = remember(headerCoverage) { { coverage: State<Float> -> headerCoverage.value = coverage } }
    val background = if (selected == TopPage.Notifications) {
        val statusBar = WindowInsets.statusBars.asPaddingValues().calculateTopPadding()
        val fadeHeight = with(LocalDensity.current) { (statusBar + 144.dp).toPx() }
        Brush.verticalGradient(listOf(colors.headerLight, colors.background), endY = fadeHeight)
    } else null
    val scheme = remember(colors) { appColorScheme(colors) }
    MaterialTheme(colorScheme = scheme) {
        val surface = if (settingsSurface) colors.settingsBackground else colors.background
        ProvideAppTextStyle(language) {
            BoxWithConstraints(Modifier.fillMaxSize()) {
                // 幅の広い画面では子画面にも左レールを出し、親のトップを選択中にする。
                val rail = allowRail && maxWidth >= AndroidLayout.railMinWidth
                val preference = LocalNavigationRailPreference.current ?: rememberSaveable { mutableStateOf<Boolean?>(null) }
                val expandedRail = preference.value ?: (maxWidth >= AndroidLayout.expandedRailMinWidth)
                val safeInsets = WindowInsets.safeDrawing.asPaddingValues()
                val direction = LocalLayoutDirection.current
                val availableWidth = maxWidth - safeInsets.calculateLeftPadding(direction) - safeInsets.calculateRightPadding(direction)
                val expandedRailWidth = if (rail) navigationRailExpandedWidth(availableWidth) else 0.dp
                val targetRailWidth = when {
                    !rail -> 0.dp
                    expandedRail -> expandedRailWidth
                    else -> NavigationRailDesign.collapsedWidth
                }
                Column(Modifier.fillMaxSize()
                    .then(if (background != null) Modifier.background(background) else Modifier.background(surface))
                ) {
                    Spacer(Modifier.fillMaxWidth().windowInsetsTopHeight(WindowInsets.safeDrawing)
                        .then(if (background == null) Modifier.drawBehind {
                            val coverage = headerCoverage.value?.value ?: if (homeHeader?.visible == false) 0f else 1f
                            drawRect(if (!settingsSurface && tintedHeader) lerp(surface, colors.headerLight, coverage) else surface)
                        } else Modifier))
                    Row(Modifier.fillMaxSize()
                        .consumeWindowInsets(WindowInsets.safeDrawing.only(WindowInsetsSides.Top))
                        .windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Horizontal))
                    ) {
                        if (rail) AppNavigationRail(section, expandedRail, expandedRailWidth, colors,
                            onExpandedChange = { preference.value = it }, onSelect = onSelect)
                        Column(Modifier.weight(1f).fillMaxHeight()
                            .bottomSurface(if (hasBottomBar && !rail) colors.quietSurface else surface)) {
                            CompositionLocalProvider(
                                LocalNavigationRailTargetWidth provides targetRailWidth,
                                LocalHeaderCoverage provides reportHeader,
                                // Material の波紋は LocalContentColor を基準にする。独自の背景にもテーマの前景色を渡す。
                                LocalContentColor provides colors.foreground,
                            ) {
                                Column(Modifier.weight(1f).fillMaxWidth()) { screen(colors) }
                            }
                            if (selected != null && !rail) AppNavigationBar(selected, colors, onSelect)
                        }
                    }
                }
            }
        }
    }
}

/** レールと本文の実幅ごとに直上の面を延ばす。下端の余白は各列で一度だけ取る。 */
@Composable
internal fun Modifier.bottomSurface(color: Color): Modifier {
    val bars = WindowInsets.navigationBars
    val ime = WindowInsets.ime
    return drawBehind {
        val height = bars.getBottom(this).toFloat().coerceAtMost(size.height)
        if (height > 0f && ime.getBottom(this) == 0) {
            drawRect(color, Offset(0f, size.height - height), Size(size.width, height))
        }
    }.windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Bottom))
}

class PageHeaderPalette(val background: Color) {
    val foreground: Color
        get() {
            val luminance = background.luminance() + 0.05
            return if (luminance / 0.05 >= 1.05 / luminance) Color.Black else Color.White
        }
}

@Composable
fun TopPageHeader(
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
    compactTitle: Boolean = onOpen != null,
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
        PageHeaderTitle(title, description, foreground, secondary, locked, onOpen,
            androidLabel("android.channel.openSettings", "チャンネル設定を開く"), Modifier.weight(1f),
            topLevel = topLevel, titleWeight = titleWeight, compactTitle = compactTitle)
        // 48dp の操作領域自体に余白があるので、タブ間でボタンの間隔を変えない。
        OmikujiHeaderAction(colors, foreground)
        if (topLevel) Row(verticalAlignment = Alignment.CenterVertically, content = actions) else actions()
    }
}

@Composable
internal fun PageHeaderTitle(
    title: String, description: String?, foreground: Color, secondary: Color, locked: Boolean,
    onOpen: (() -> Unit)?, openLabel: String, modifier: Modifier, menuProgress: State<Float>? = null,
    topLevel: Boolean = false, titleWeight: FontWeight = AndroidWeights.emphasis,
    compactTitle: Boolean = onOpen != null,
) {
    val titleAction = if (onOpen == null) Modifier else Modifier
        .heightIn(min = AndroidControlSize.target)
        .clip(MaterialTheme.shapes.medium)
        .clickable(role = Role.Button, onClickLabel = openLabel, onClick = onOpen)
    Row(
        modifier.then(titleAction),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        if (locked) UiGlyph(UiIcon.ChannelLockKeyhole, secondary, iconSize = AndroidControlSize.inlineIcon)
        val encryptedLabel = androidLabel("e2ee.badge", "暗号化")
        Column(Modifier.weight(1f).semantics { if (locked) stateDescription = encryptedLabel }) {
            Text(title, color = foreground, fontSize = if (compactTitle) PageHeaderDesign.minimumTitle else PageHeaderDesign.title,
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
        if (onOpen != null) {
            if (menuProgress != null) ChannelMenuArrow(menuProgress, secondary)
            else UiGlyph(UiIcon.Next, secondary, iconSize = AndroidControlSize.inlineIcon)
        }
    }
}

@Composable
fun ZooBadge(colors: AndroidColors, modifier: Modifier = Modifier) {
    androidx.compose.foundation.Image(
        androidx.compose.ui.res.painterResource(works.zli.zoo.shared.R.drawable.zoo_mark), null,
        modifier.background(androidx.compose.ui.res.colorResource(works.zli.zoo.shared.R.color.zoo_brand_yellow), CircleShape),
    )
}
