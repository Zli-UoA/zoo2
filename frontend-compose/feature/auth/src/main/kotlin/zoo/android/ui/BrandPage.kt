package zoo.android.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

@Composable
fun BrandPage(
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
