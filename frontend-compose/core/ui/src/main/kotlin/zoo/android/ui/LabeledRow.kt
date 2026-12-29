package zoo.android.ui

import androidx.compose.foundation.layout.*
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

@Composable
fun LabeledRow(
    title: String, detail: String?, colors: AndroidColors, modifier: Modifier = Modifier,
    titleWeight: FontWeight = AndroidWeights.body, leading: (@Composable () -> Unit)? = null,
    detailMaxLines: Int = Int.MAX_VALUE,
    titleColor: Color = colors.foreground,
    detailColor: Color = colors.secondary,
    /** 名前の直後に置く小さな印（ステータスの絵文字など）。 */
    titleSuffix: (@Composable () -> Unit)? = null,
    /** 一部を太字にした題名。あれば [title] の代わりに表示する。 */
    richTitle: AnnotatedString? = null,
    trailing: @Composable () -> Unit = {},
) {
    Row(Modifier.fillMaxWidth().then(modifier).heightIn(min = AndroidControlSize.target)
        .padding(horizontal = 16.dp, vertical = 8.dp), verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp)) {
        leading?.invoke()
        Column(Modifier.weight(1f)) {
            if (richTitle != null) Text(richTitle, color = titleColor, fontSize = 16.sp, fontWeight = titleWeight)
            else if (titleSuffix == null) Text(title, color = titleColor, fontSize = 16.sp, fontWeight = titleWeight)
            else Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(UserStatusDesign.nameGap)) {
                Text(title, Modifier.weight(1f, fill = false), color = titleColor, fontSize = 16.sp, fontWeight = titleWeight)
                titleSuffix()
            }
            if (!detail.isNullOrEmpty()) Text(detail, color = detailColor, fontSize = 13.sp,
                maxLines = detailMaxLines, overflow = TextOverflow.Ellipsis)
        }
        trailing()
    }
}
