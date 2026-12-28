package zoo.android

import android.content.Context
import androidx.compose.runtime.*
import androidx.compose.ui.text.TextRange
import io.ktor.http.encodeURLParameter
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import zoo.Session
import zoo.android.ui.ChannelSection
import zoo.android.ui.InputState
import zoo.android.ui.LocalAndroidTranslation
import zoo.android.ui.ShareDestinationListState
import zoo.android.ui.ShareSheet

class ShareEntryState internal constructor(
    val incoming: IncomingShare?,
    val sameLogin: Boolean,
    val list: ShareDestinationListState,
    val destinations: List<ChannelSection>,
    internal val account: ShareAccount?,
    internal val offline: Boolean,
)

/** 共有を受けた時のログインと、復元後に選択を適用するログインが一致するまで待つ。 */
class ShareEntry(
    private val context: Context,
    private val currentShare: () -> IncomingShare?,
    private val finishShare: () -> Unit,
    private val readSavedDraft: (ShareAccount, String) -> String,
    private val cachedShareDestinations: (ShareAccount, String, CachedChannelList) -> List<ChannelSection>,
) {
    private var pendingDestination by mutableStateOf<PendingShareDestination?>(null)

    fun pending(incoming: IncomingShare?) = pendingDestination?.takeIf { it.share === incoming }

    fun clear() {
        pendingDestination = null
    }

    fun waiting(onReconnect: Boolean) {
        if (!onReconnect || currentShare()?.offlineText != true || pendingDestination?.channelId == null) clear()
    }

    fun consume(incoming: IncomingShare?) {
        if (pendingDestination?.share === incoming) clear()
    }

    fun finish(incoming: IncomingShare?) {
        if (currentShare() === incoming) {
            clear()
            finishShare()
        }
    }

    @Composable
    fun rememberPicker(
        current: Session?, startupAccount: ShareAccount?, startupChannels: StartupDisplaySource?,
        language: String, visible: Boolean, restoring: Boolean, restoreOnReconnect: Boolean, canRestore: Boolean,
    ): ShareEntryState {
        val incoming = currentShare()
        val offlinePicker = current == null && !restoring && restoreOnReconnect && canRestore &&
            incoming?.offlineText == true
        val cachedAccount = startupAccount.takeIf { restoring || current != null || offlinePicker }
        val shareAccount = current?.let { ShareAccount(it.config.apiBaseUrl, it.config.userId) }
            ?: cachedAccount
        val sameShareLogin = remember(incoming, current, shareAccount) {
            incoming != null && shareAccount != null && incoming.sameLogin(shareAccount)
        }
        val sheet = remember(incoming) { ShareSheet() }
        val shareList = remember(sheet, shareAccount) { ShareDestinationListState(sheet) }
        val showOfflinePicker = offlinePicker && sameShareLogin
        val shareListSource = startupChannels?.saved
        // 接続直後、同期した候補を用意する間も同じ共有要求で表示中の一覧を引き継ぐ。
        val cachedDestinations = key(shareList, language) {
            val sections by produceState(emptyList<ChannelSection>(), visible, shareListSource, current) {
                if (visible && value.isEmpty() && incoming != null && cachedAccount != null && cachedAccount == shareAccount &&
                    shareListSource != null && (current == null || !sameShareLogin)) {
                    value = withContext(Dispatchers.IO) { cachedShareDestinations(cachedAccount, language, shareListSource) }
                }
            }
            sections
        }
        return ShareEntryState(incoming, sameShareLogin, shareList, cachedDestinations, cachedAccount, showOfflinePicker)
    }

    @Composable
    fun OfflinePicker(
        picker: ShareEntryState, startupChannels: StartupDisplaySource?, navigation: NavigationHistory,
        language: String, dark: Boolean, restoring: Boolean, visible: Boolean,
        isVisible: () -> Boolean, isCurrent: (StartupDisplaySource) -> Boolean,
        draft: (String) -> InputState?, onDraft: (String, InputState) -> Unit,
    ) {
        val incoming = picker.incoming ?: return
        val cachedAccount = picker.account
        val cachedDestinations = picker.destinations
        if (picker.offline && cachedAccount != null && cachedDestinations.isNotEmpty()) {
            val selected = pending(incoming)
            LaunchedEffect(selected, cachedDestinations, visible) {
                if (!isVisible()) return@LaunchedEffect
                val channelId = selected?.channelId ?: return@LaunchedEffect
                val channels = startupChannels ?: return@LaunchedEffect
                val channel = channels.rowsById[channelId] ?: return@LaunchedEffect
                val (append, saved) = withContext(Dispatchers.IO) {
                    channels.cache.prepareOfflineShare(channel, incoming::appendTo) to
                        readSavedDraft(cachedAccount, channelId)
                }
                if (pendingDestination !== selected || !isVisible()) return@LaunchedEffect
                pendingDestination = null
                if (currentShare() !== incoming || selected.account != cachedAccount || !isCurrent(channels) ||
                    !incoming.sameLogin(cachedAccount) ||
                    cachedDestinations.none { section -> section.channels.any { it.id == channelId } }) return@LaunchedEffect
                val old = draft(channelId) ?: InputState(text = saved)
                val text = append(old.text)
                onDraft(channelId, old.copy(text = text, selection = TextRange(text.length)))
                navigation.navigate("/channels/${channelId.encodeURLParameter()}")
                finishShare()
            }
        }
        if ((restoring || picker.offline) && incoming.target == null) {
            key(incoming) {
                // ログインの復元中は Session がないので、表示言語の辞書を直接渡す。
                CompositionLocalProvider(LocalAndroidTranslation provides { key, args -> context.appText(key, *args) }) {
                    val destinations = cachedDestinations.takeUnless { restoring && it.isEmpty() }
                    IncomingShareSheet(language, incoming, destinations, dark,
                        busy = pendingDestination?.share === incoming,
                        error = null,
                        cancel = { finish(incoming) },
                        allowCancelWhileBusy = true,
                        state = picker.list,
                        allowSelection = cachedAccount != null,
                        channelsOnly = picker.offline,
                    ) { channelId ->
                        if (cachedAccount != null && currentShare() === incoming && isVisible() &&
                            pendingDestination?.share !== incoming) {
                            pendingDestination = PendingShareDestination(incoming, cachedAccount, channelId)
                        }
                    }
                }
            }
        }
    }
}
