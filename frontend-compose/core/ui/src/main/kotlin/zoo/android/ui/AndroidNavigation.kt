package zoo.android.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Badge
import androidx.compose.material3.BadgedBox
import androidx.compose.material3.LocalContentColor
import androidx.compose.material3.ShortNavigationBar
import androidx.compose.material3.ShortNavigationBarArrangement
import androidx.compose.material3.ShortNavigationBarItem
import androidx.compose.material3.ShortNavigationBarItemDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.WideNavigationRail
import androidx.compose.material3.WideNavigationRailDefaults
import androidx.compose.material3.WideNavigationRailItem
import androidx.compose.material3.WideNavigationRailItemDefaults
import androidx.compose.material3.WideNavigationRailValue
import androidx.compose.material3.rememberWideNavigationRailState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.key
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.dp

@Composable
internal fun AppNavigationBar(selected: TopPage, colors: AndroidColors, onSelect: (TopPage) -> Unit) {
    ShortNavigationBar(
        // 親の最大幅を利用する。最小幅も固定すると 1.4.0 の各項目がバーと同じ幅になる。
        modifier = Modifier.testTag("navigation-bar"),
        containerColor = colors.quietSurface,
        arrangement = ShortNavigationBarArrangement.EqualWeight,
        // AndroidShell がコンテンツとナビに共通の safeDrawing を適用する。
        windowInsets = WindowInsets(0, 0, 0, 0),
    ) {
        val itemColors = ShortNavigationBarItemDefaults.colors(
            selectedIconColor = colors.foreground,
            selectedIndicatorColor = colors.headerLight,
            unselectedIconColor = colors.secondary,
        )
        for (page in navigationPages()) key(page) {
            val title = androidLabel(page.translationKey, page.title)
            ShortNavigationBarItem(
                selected = page == selected,
                onClick = { onSelect(page) },
                icon = { NavigationIcon(page, colors) },
                label = null,
                modifier = Modifier.semantics { contentDescription = title },
                colors = itemColors,
            )
        }
    }
}

@Composable
internal fun AppNavigationRail(
    selected: TopPage?,
    expanded: Boolean,
    colors: AndroidColors,
    onSelect: (TopPage) -> Unit,
) {
    val state = key(expanded) {
        rememberWideNavigationRailState(if (expanded) WideNavigationRailValue.Expanded else WideNavigationRailValue.Collapsed)
    }
    WideNavigationRail(
        modifier = Modifier.width(if (expanded) NavigationRailDesign.expandedWidth else NavigationRailDesign.collapsedWidth)
            .testTag("navigation-rail"),
        state = state,
        colors = WideNavigationRailDefaults.colors(containerColor = colors.quietSurface),
        windowInsets = WindowInsets(0, 0, 0, 0),
    ) {
        val itemColors = WideNavigationRailItemDefaults.colors(
            selectedIconColor = colors.foreground,
            selectedTextColor = colors.foreground,
            selectedIndicatorColor = colors.headerLight,
            unselectedIconColor = colors.secondary,
            unselectedTextColor = colors.secondary,
        )
        // 1.4.0 のレールにはスクロールがないため、高さが足りない横向きでも全項目に届くようにする。
        Column(
            Modifier.fillMaxWidth().verticalScroll(rememberScrollState()),
        ) {
            ZooBadge(colors, Modifier.padding(start = NavigationRailDesign.logoInset, bottom = NavigationRailDesign.logoGap)
                .size(NavigationRailDesign.logoSize))
            Column(verticalArrangement = if (expanded) Arrangement.Top else Arrangement.spacedBy(NavigationRailDesign.collapsedItemGap)) {
                for (page in navigationPages()) key(page) {
                    WideNavigationRailItem(
                        selected = page == selected,
                        onClick = { onSelect(page) },
                        icon = { NavigationIcon(page, colors) },
                        label = { Text(androidLabel(page.translationKey, page.title), maxLines = 2, overflow = TextOverflow.Ellipsis) },
                        railExpanded = expanded,
                        modifier = Modifier.fillMaxWidth().heightIn(
                            min = if (expanded) AndroidControlSize.target else NavigationRailDesign.collapsedItemHeight,
                        ),
                        colors = itemColors,
                    )
                }
            }
        }
    }
}

@Composable
private fun NavigationIcon(page: TopPage, colors: AndroidColors) {
    val count = if (page == TopPage.Notifications) LocalUnreadNotificationCount.current() else 0
    val iconColor = LocalContentColor.current
    BadgedBox(
        badge = {
            if (count > 0) {
                val description = androidLabel(zoo.pluralKey("notifications.unread", count), "未読通知 $count 件",
                    "count" to count.toString())
                Badge(
                    modifier = Modifier.clearAndSetSemantics { contentDescription = description },
                    containerColor = colors.unread,
                    contentColor = colors.background,
                ) {
                    val density = LocalDensity.current
                    CompositionLocalProvider(LocalDensity provides Density(density.density, density.fontScale.coerceAtMost(1.2f))) {
                        Text(if (count > 99) "99+" else count.toString(), maxLines = 1)
                    }
                }
            }
        },
    ) {
        UiGlyph(page.icon, iconColor)
    }
}
