package zoo.android.ui

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

@Composable
fun DirectoryPage(
    title: String, query: String, results: List<SelectionItem>, colors: AndroidColors,
    back: () -> Unit, search: (String) -> Unit, select: (String) -> Unit,
    submit: String?, canSubmit: Boolean, encryption: Boolean?, encryptionLocked: Boolean, onSubmit: () -> Unit, onEncryption: () -> Unit,
) {
    PageHeader(title, colors, onBack = back)
    val reduced = LocalReducedMotion.current || !LocalPageActive.current
    Column(Modifier.fillMaxSize().padding(vertical = 16.dp)) {
        SearchInput(query, search, androidLabel("search.action", "検索"), colors, Modifier.padding(horizontal = 16.dp))
        LazyColumn(Modifier.weight(1f).contentArrival(results.isEmpty(), enabled = !reduced),
            contentPadding = PaddingValues(vertical = 8.dp)) {
            items(results, key = { it.id }) { item ->
                LabeledRow(item.title, item.detail, colors,
                    selectionPlacement(reduced).selectionBackground(item.selected == true, colors.headerLight)
                        .clickable(enabled = item.unavailable == null, role = Role.Button) { select(item.id) },
                    titleWeight = if (item.isUserName) AndroidWeights.userName else AndroidWeights.body,
                    leading = if (item.showAvatar) ({ TimelineAvatar(item.title, item.avatar, colors, presenceUserId = item.id) }) else null,
                    titleSuffix = if (item.isUserName) ({ UserStatusEmoji(item.id, colors) }) else null) {
                    val selected = item.selected
                    val unavailable = item.unavailable
                    if (unavailable != null) Text(unavailable, color = colors.secondary, fontSize = 13.sp)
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
fun ChannelEditorPage(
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
    val spacing = Arrangement.spacedBy(SettingsDesign.inset)
    Column(Modifier.fillMaxSize().imePadding().verticalScroll(rememberScrollState()).padding(SettingsDesign.inset),
        verticalArrangement = spacing) {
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
        }
        if (!screen.offline && !screen.loading && (!screen.loadFailed || screen.hasCachedValues)) {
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
            @Composable
            fun option() {
                if (selection == null) return
                Row(Modifier.fillMaxWidth().heightIn(min = AndroidControlSize.target)
                    .toggleable(selection, role = Role.Switch) { dispatch(AndroidUiAction.OpenSetting(id)) },
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(label, Modifier.weight(1f), color = colors.foreground)
                    SettingsSwitch(selection, onCheckedChange = null)
                }
            }
            if (id == "channel-encrypted" && screen.privateChannel != null && screen.creating) {
                Column(Modifier.fillMaxWidth().selectionSize(), verticalArrangement = spacing) {
                    option()
                    Text(if (selection == true) androidLabel("android.channelEditor.publicRemovesEncryption", "公開に切り替えると暗号化は解除されます。")
                        else androidLabel("android.channelEditor.encryptionNeedsPrivate", "暗号化を利用するにはチャンネルを非公開にします。"),
                        color = colors.secondary, fontSize = 13.sp)
                }
            } else option()
        }
        Spacer(Modifier.weight(1f))
        Box(Modifier.fillMaxWidth(), contentAlignment = if (screen.channelDetails != null) Alignment.Center else Alignment.CenterEnd) {
            TextAction(screen.submitLabel, colors, screen.canSubmit,
                icon = if (screen.creating) UiIcon.Add else UiIcon.Save) { dispatch(AndroidUiAction.SubmitChannel) }
        }
    }
}
