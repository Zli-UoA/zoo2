package zoo.android

import androidx.compose.runtime.*
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.coroutines.withContext
import zoo.*
import zoo.android.ui.TimelineItem
import zoo.android.ui.MessageTranslation

/** 同じ表示条件の復元結果を使う。リアクションだけが変わった行は差分を反映する。 */
internal class PreparedConversation(
    private val source: ConversationRowMapper,
    val mapper: TimelineEntryMapper,
    val timestamps: Map<String, Long>,
    private val entries: Map<String, Pair<Row, TimelineItem>>,
) {
    // 端末にあるカードの読み出しだけを初回の行配置と並行させる。通信は表示範囲が決まってから。
    fun initialLinks(rows: List<Row>, slot: ConversationSlot, viewport: ConversationViewport?): List<String> {
        val anchor = viewport?.messageId?.let { id -> rows.indexOfFirst { it.text("id") == id } } ?: -1
        val start = when {
            viewport?.followTail == true -> (rows.size - INITIAL_ROWS).coerceAtLeast(0)
            anchor >= 0 -> anchor
            slot is ConversationSlot.Replies -> 0
            else -> (rows.size - INITIAL_ROWS).coerceAtLeast(0)
        }
        return rows.subList(start, minOf(rows.size, start + INITIAL_ROWS))
            .mapNotNull { entries[it.text("id")]?.second?.link }.distinct()
    }

    private companion object {
        // 標準文字の本文だけの会話で初回に配置する行数。残りは各行の表示時に読む。
        const val INITIAL_ROWS = 8
    }

    fun find(current: ConversationRowMapper?, row: Row): TimelineItem? {
        if (current !== source) return null
        val saved = entries[row.text("id")] ?: return null
        if (saved.first == row) return saved.second
        // 保存済みの本文を表示中に、同期でリアクションだけが更新された場合。
        val before = saved.first["display_data"] as? Row ?: return null
        val after = row["display_data"] as? Row ?: return null
        if (before["reactions"] == after["reactions"] || before - "reactions" != after - "reactions" ||
            saved.first - "display_data" != row - "display_data") return null
        return mapper.updateReactions(saved.second, displayReactions(row), source.users)
    }
}

/** セッションや操作状態を参照せず、SQLite の復号済み JSON から通常のメッセージだけを変換する。 */
internal class ConversationRowMapper(
    val users: Map<String, Row>,
    private val writable: Boolean,
    private val unknownAuthor: String,
    private val canForward: Boolean = false,
    private val mentionUsernames: Set<String> = emptySet(),
    private val allowPreview: Boolean = true,
    private val translation: (Row, TimelineItem) -> MessageTranslation? = { _, _ -> null },
    private val createMapper: (parse: (String) -> Long?) -> TimelineEntryMapper,
) {
    fun prepare(rows: List<Row>, previous: PreparedConversation? = null): PreparedConversation {
        // 表示時刻に使ったミリ秒をこの保存範囲の既読判定と日付区切りでも使う。
        // 同じIDでも日時が訂正されるため、キーは変換前の日時そのものにする。
        val timestamps = HashMap<String, Long>(rows.size)
        val mapper = createMapper { raw ->
            timestamps[raw] ?: timestampMillis(raw)?.also { timestamps[raw] = it }
        }
        val entries = buildMap {
            for (row in rows) {
                if (!isPlaintextBeforeEncryption(row) || row.present("deleted_at") ||
                    row.present("visibility") || row.nested("post").isNotEmpty()) continue
                val reusable = previous?.find(this@ConversationRowMapper, row)
                val item = if (reusable != null) {
                    val raw = row.text("created_at")
                    previous.timestamps[raw]?.let { timestamps[raw] = it }
                    reusable
                } else {
                    val mapped = mapper.entry(row, users, displayAttachments(row), displayReactions(row), writable,
                        allowPreview = allowPreview, unknownAuthor = unknownAuthor, canForward = canForward,
                        mentionUsernames = mentionUsernames)
                    // 暗号化に切り替わる前の平文は表示だけ許し、編集と外部のプレビューを無効にする。
                    val item = if (allowPreview) mapped else mapped.copy(editable = false)
                    translation(row, item)?.let { item.copy(translation = it) } ?: item
                }
                put(item.id, row to item)
            }
        }
        return PreparedConversation(this, mapper, timestamps, entries)
    }
}

internal class ConversationRestore(
    val saved: SavedConversation?, val rows: List<Row> = emptyList(), val history: MessageHistoryWindow? = null,
    val prepared: PreparedConversation? = null,
)

private suspend fun AndroidPlatform.restoreConversation(
    channel: String, slot: ConversationSlot, mapper: ConversationRowMapper?,
): ConversationRestore {
    val saved = readConversation(channel, slot) ?: return ConversationRestore(null)
    return if (slot is ConversationSlot.Focus || slot is ConversationSlot.Unread) {
        ConversationRestore(saved, history = decodeDisplayHistory(saved.raw))
    } else {
        val rows = runCatching { decodeCachedMessagePage(saved.raw).first }.getOrDefault(emptyList())
        // Main での初回配置を待たず、読み出した範囲の通常の行だけを準備する。
        val prepared = try {
            mapper?.prepare(rows)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            // 通常の変換に戻す。位置と、読み出せた行は残す。
            null
        }
        ConversationRestore(saved, rows, prepared = prepared)
    }
}

@Composable
internal fun conversationRestore(
    platform: AndroidPlatform, table: SyncedTable?, channel: String?, slot: ConversationSlot?,
    visible: Boolean, protect: Boolean = true, mapper: ConversationRowMapper? = null,
): StateFlow<ConversationRestore?> = key(platform, table, channel, slot) {
    val result = remember { MutableStateFlow<ConversationRestore?>(null) }
    LaunchedEffect(visible, protect) {
        if (!visible || channel == null || table == null || slot == null) return@LaunchedEffect
        val needsRestore = result.value == null
        val revision = platform.conversationRevision(channel)
        withContext(Dispatchers.Default) {
            platform.observeConversationWindow(channel, slot, protect || slot !is ConversationSlot.Unread) {
                if (!needsRestore) return@observeConversationWindow
                val restored = platform.restoreConversation(channel, slot, mapper)
                withContext(Dispatchers.Main.immediate) {
                    if (platform.conversationRevision(channel) == revision) result.value = restored
                }
            }
        }
    }
    result
}

internal data class ResumedConversation(
    val reader: SyncedTable.HistoryReader,
    val window: MessageHistoryWindow?,
    val showCachedRows: Boolean,
    val useSavedBase: Boolean,
    val historyFailed: Boolean,
    val finish: () -> Unit,
)

/** 保存位置の有無と親の到着を、履歴取得と表示変換で同じ条件で判定する。 */
internal class ResumeCoverage(
    root: String?, restoredAnchor: String?, rows: List<Row>, basePage: PageState?,
) {
    val confirmed = basePage?.loaded == true && (root == null || rows.any { it.text("id") == root })
    val anchorCovered = restoredAnchor == null || rows.any {
        it.text("id") == restoredAnchor && !it.present("deleted_at") &&
            (restoredAnchor == root || pageCovers(basePage?.oldest, it.text("created_at"), restoredAnchor))
    }
}

@Composable
internal fun resumeConversation(
    messageTable: SyncedTable?, baseSlot: ConversationSlot, visitId: String, restore: ConversationRestore?,
    cachedRows: List<Row>, rows: List<Row>, basePage: PageState?, online: Boolean, visible: Boolean, enabled: Boolean,
    onDeleted: suspend (SavedConversation, String) -> Unit,
    showCachedBodyBeforeSync: Boolean = false,
    discardResume: suspend (Long) -> Unit = {},
): ResumedConversation {
    val root = (baseSlot as? ConversationSlot.Replies)?.root
    val restoreReader = remember(messageTable, baseSlot) { SyncedTable.HistoryReader(restoresViewport = true) }
    DisposableEffect(messageTable, restoreReader) {
        val detach = messageTable?.attachHistory(restoreReader)
        onDispose { detach?.invoke() }
    }
    var useSavedBase by remember(messageTable, visitId, baseSlot) { mutableStateOf(true) }
    val restoredAnchor = restore?.saved?.viewport?.messageId
    val resumeTarget = cachedRows.firstOrNull { it.text("id") == restoredAnchor }
    val coverage = remember(root, restoredAnchor, rows, basePage) { ResumeCoverage(root, restoredAnchor, rows, basePage) }
    val baseConfirmed = coverage.confirmed
    val anchorCovered = coverage.anchorCovered
    val canResumeBase = enabled && useSavedBase && !showCachedBodyBeforeSync
    val resumedHistory = restoreReader.window.collectChannelState().value.takeIf { canResumeBase }
    val needsCachedBody = if (showCachedBodyBeforeSync) !baseConfirmed else enabled && (!baseConfirmed || !anchorCovered)
    val showSavedBase = useSavedBase && cachedRows.isNotEmpty() && resumedHistory == null && needsCachedBody
    var historyFailed by remember(messageTable, visitId, baseSlot) { mutableStateOf(false) }
    LaunchedEffect(messageTable, baseSlot, resumeTarget, canResumeBase, baseConfirmed, anchorCovered, online, visible,
        showCachedBodyBeforeSync) {
        if (showCachedBodyBeforeSync && baseConfirmed) {
            useSavedBase = false
            return@LaunchedEffect
        }
        if (!canResumeBase || !baseConfirmed || !online || !visible || restore == null) return@LaunchedEffect
        if (anchorCovered || resumeTarget == null || restore.saved == null) {
            useSavedBase = false
        } else if (restoreReader.window.value == null && messageTable != null) {
            // The saved row is now outside the current live page. Reuse the bounded history request
            // around that row, without paging through the intervening messages or moving the list.
            try {
                historyFailed = false
                val restored = messageTable.openMessageHistory(resumeTarget, restoreReader,
                    onMissingAnchor = {
                        useSavedBase = false
                        onDeleted(restore.saved, resumeTarget.text("id"))
                    })
                if (restored == null) historyFailed = true
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                historyFailed = true
            }
        }
    }
    val coroutineScope = rememberCoroutineScope()
    return ResumedConversation(restoreReader, resumedHistory, showSavedBase, useSavedBase, historyFailed) {
        useSavedBase = false
        restoreReader.clear()
        val epoch = messageTable?.displayCacheGeneration(messageTable.pageGeneration.value) ?: restore?.saved?.generation
        if (epoch != null) coroutineScope.launch(start = CoroutineStart.UNDISPATCHED) {
            // Finish the discard even if returning to the tail immediately leaves this screen.
            withContext(NonCancellable) { discardResume(epoch) }
        }
    }
}

internal fun displayedConversationSlot(
    base: ConversationSlot, focus: ConversationSlot.Focus?, focusWindow: MessageHistoryWindow?,
    displayedHistory: MessageHistoryWindow?, viewingUnread: Boolean,
): ConversationSlot = when {
    viewingUnread -> ConversationSlot.Unread(displayedHistory?.cursor)
    focus != null && focusWindow != null && displayedHistory === focusWindow -> focus
    else -> base
}

internal fun restoreCachedViewport(
    saved: ConversationViewport?, recent: ConversationViewport?, synchronizedRows: List<Row>?,
): ConversationViewport? = recent?.takeIf { position ->
    position.messageId != null && synchronizedRows?.any {
        it.text("id") == position.messageId && !it.present("deleted_at")
    } == true
}?.copy(followTail = false) ?: saved

@Composable
internal fun persistConversationViewport(
    platform: AndroidPlatform, messageTable: SyncedTable?, channelId: String?, positionSlot: ConversationSlot,
    resumedHistory: MessageHistoryWindow?, basePage: PageState?, generation: Int, restore: ConversationRestore?,
    savedHistory: ConversationRestore?, showSavedBase: Boolean, visible: Boolean,
    livePositionedHistory: MessageHistoryWindow?, historyReader: SyncedTable.HistoryReader,
): (ConversationViewport) -> Unit {
    var viewport by remember(messageTable, positionSlot, savedHistory?.saved?.slot, showSavedBase, resumedHistory != null) {
        mutableStateOf<ConversationViewport?>(null)
    }
    LaunchedEffect(messageTable, positionSlot, resumedHistory, viewport, basePage, generation, visible,
        restore, savedHistory, showSavedBase, livePositionedHistory, historyReader) {
        val position = viewport ?: return@LaunchedEffect
        if (!visible || channelId == null || messageTable == null || restore == null) return@LaunchedEffect
        val epoch = messageTable.displayCacheGeneration(generation) ?: return@LaunchedEffect
        if (livePositionedHistory != null) {
            messageTable.saveHistoryViewport(historyReader, livePositionedHistory, position)
            return@LaunchedEffect
        }
        val fallback = savedHistory?.saved?.slot as? ConversationSlot.Replies
        if (positionSlot is ConversationSlot.Focus && fallback != null) {
            platform.saveInferredFocusViewport(channelId, positionSlot, fallback, epoch, position)
            return@LaunchedEffect
        }
        val diskSlot = savedHistory?.saved?.slot ?: restore.saved?.slot.takeIf { showSavedBase }
        val slot = diskSlot ?: when {
            resumedHistory != null -> ConversationSlot.Resume((positionSlot as? ConversationSlot.Replies)?.root)
            else -> positionSlot
        }
        val live = diskSlot == null && resumedHistory == null && basePage?.loaded == true
        val saved = platform.writeConversation(channelId, slot, epoch, null, position, live = live, fallbackToResume = live)
        if (!saved && live) {
            val scope = when (positionSlot) {
                ConversationSlot.Main -> PageScope.Main
                is ConversationSlot.Replies -> PageScope.Replies(positionSlot.root)
                else -> null
            }
            if (scope != null) messageTable.retainOlderViewport(scope, position, basePage)
        }
    }
    return { viewport = it }
}
/** 投稿やスレッドの親をIDで取得するときの試行回数。 */
private const val MAX_FOCUS_FAILURES = 3

internal data class ConversationRows(
    val displayed: List<Row>, val displayedOrder: List<Row>, val ordered: List<Row>,
    val historicalThreadParent: Row?, val threadFromUnreadWindow: Boolean,
)

internal fun showCachedRepliesForThreadLink(
    thread: String?, linkedThread: String?, linkedMessage: String?, focusMessage: String?, rows: List<Row>,
): Boolean = thread != null && linkedThread == thread && linkedMessage != null &&
    (focusMessage == linkedMessage || linkedMessage == thread &&
        rows.any { it.text("id") == thread && it.present("deleted_at") })

internal fun conversationRows(
    rows: List<Row>, cachedBaseRows: List<Row>, currentThread: String?, unreadOpen: Boolean,
    viewingHistory: MessageHistoryWindow?, parentHistory: MessageHistoryWindow?, unreadWindow: MessageHistoryWindow?,
    showSavedBase: Boolean, historyFromDisk: Boolean, focusMessage: String?, online: Boolean,
    liveFocusCovered: Boolean, cachedFocusCovered: Boolean,
): ConversationRows {
    val historicalThreadParent = currentThread?.let { id ->
        val channelHistory = parentHistory ?: unreadWindow.takeIf { unreadOpen }
        channelHistory?.rows?.firstOrNull { it.text("id") == id }
    }
    val threadFromUnreadWindow = unreadOpen && currentThread != null
    val missingThreadParent = historicalThreadParent?.takeIf { rows.none { it.text("id") == currentThread } }
    val historyRows = viewingHistory?.let { window ->
        val last = window.rows.lastOrNull()
        if (historyFromDisk || window.hasNewer || last == null) window.rows else {
            val parentId = (window.scope as? PageScope.Replies)?.rootId.orEmpty()
            val lastTime = last.text("created_at")
            val lastId = last.text("id")
            window.rows + rows.asSequence().filter { row ->
                val time = row.text("created_at")
                row.text("parent_id") == parentId && !row.present("deleted_at") &&
                    (time > lastTime || (time == lastTime && row.text("id") > lastId))
            }.sortedWith(compareBy({ it.text("created_at") }, { it.text("id") })).toList()
        }
    }.orEmpty()
    val displayedRows = if (viewingHistory != null) {
        when (val scope = viewingHistory.scope) {
            PageScope.Main -> historyRows
            is PageScope.Replies -> listOfNotNull(
                rows.firstOrNull { it.text("id") == scope.rootId }
                    ?: viewingHistory.threadRoot
                    ?: cachedBaseRows.firstOrNull { it.text("id") == scope.rootId },
            ) + historyRows
        }
    } else if (showSavedBase) {
        val deletedRows = rows.asSequence().filter { it.present("deleted_at") }.associateBy { it.text("id") }
        // The thread still needs its parent's deletion marker even though no deleted body is rendered.
        cachedBaseRows.map { deletedRows[it.text("id")] ?: it }
    } else if (missingThreadParent != null) {
        rows + missingThreadParent
    } else if (focusMessage != null && online && !liveFocusCovered && !cachedFocusCovered && currentThread != focusMessage) {
        rows.filterNot { it.text("id") == focusMessage }
    } else rows
    val ordered = rows.filterNot { it.present("deleted_at") }
        .sortedWith(compareBy({ it.text("created_at") }, { it.text("id") }))
    val displayedOrder = if (showSavedBase) displayedRows.filterNot { it.present("deleted_at") }
        .sortedWith(compareBy({ it.text("created_at") }, { it.text("id") }))
        else if (viewingHistory != null) displayedRows.filterNot { it.present("deleted_at") }
        else if (displayedRows === rows) ordered
        else if (missingThreadParent != null) {
            ordered + listOf(missingThreadParent).filterNot { it.present("deleted_at") }
        } else ordered.filterNot { it.text("id") == focusMessage }
    return ConversationRows(displayedRows, displayedOrder, ordered, historicalThreadParent, threadFromUnreadWindow)
}

@Composable
internal fun VerifyFocusedConversation(
    session: Session, platform: AndroidPlatform, messageTable: SyncedTable?, channelId: String?,
    reader: SyncedTable.HistoryReader, focusMessage: String?, focusRequest: String?,
    generation: Int, online: Boolean, visible: Boolean, cachedFocusCovered: Boolean,
    savedHistory: MessageHistoryWindow?, cacheReady: Boolean,
    verifiedHistory: Boolean, verified: () -> Unit, failed: () -> Unit,
) {
    val focusSlot = focusMessage?.let(ConversationSlot::Focus)
    // Use the live feed when it already covers the target. Otherwise open a
    // contiguous range there, without fetching the pages between it and the latest.
    LaunchedEffect(messageTable, focusRequest, online, visible, generation, cachedFocusCovered, cacheReady) {
        val table = messageTable ?: return@LaunchedEffect
        val target = focusMessage ?: return@LaunchedEffect
        if (!online || !visible || !cacheReady || verifiedHistory ||
            (cachedFocusCovered && savedHistory == null)
        ) return@LaunchedEffect
        val opened = try {
            withTimeoutOrNull(30_000) {
                val source = if (savedHistory == null) table.rows.value
                    else table.replicatedRows.value.takeIf { table.pageStates.value[PageScope.Main]?.loaded == true }.orEmpty()
                suspend fun discardFocus() {
                    if (savedHistory != null && focusSlot != null && channelId != null) {
                        table.displayCacheGeneration(generation)?.let { epoch ->
                            platform.discardSavedMessage(channelId, target, epoch)
                        }
                    }
                    failed()
                }
                var found = source.any { it.text("id") == target }
                var tries = 0
                while (!found && tries < MAX_FOCUS_FAILURES) {
                    val result = table.lookupMessage(target)
                    if (result.getOrNull() == false && savedHistory != null && focusSlot != null && channelId != null) {
                        discardFocus()
                        return@withTimeoutOrNull false
                    }
                    found = result.getOrDefault(false)
                    if (!found && ++tries < MAX_FOCUS_FAILURES) delay(500L * tries)
                }
                if (!found) return@withTimeoutOrNull false
                val row = table.rows.first { page -> page.any { it.text("id") == target } }
                    .first { it.text("id") == target }
                if (row.present("deleted_at")) {
                    discardFocus()
                    return@withTimeoutOrNull false
                }
                val range = row.text("parent_id").takeIf { it.isNotEmpty() }?.let(PageScope::Replies) ?: PageScope.Main
                val page = if (range is PageScope.Replies) {
                    if (table.pageStates.value[range]?.loaded != true) table.loadOlder(range)
                    table.pageStates.first { it[range]?.loading != true }[range]
                } else table.pageStates.first { it[range]?.loaded == true }[range]
                if (pageCovers(page?.oldest, row.text("created_at"), target)) {
                    verified()
                    return@withTimeoutOrNull true
                }
                table.openMessageHistory(row, reader, onMissingAnchor = { discardFocus() }) != null
            }
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            false
        }
        if (opened != true && savedHistory == null) {
            failed()
            session.toast = session.t("common.errors.network")
        }
    }

}

@Composable
internal fun LoadConversationThread(
    messageTable: SyncedTable?, currentThread: String?, online: Boolean, visible: Boolean,
    threadRetry: Int, threadFromUnreadWindow: Boolean, cachedRoot: Boolean, loadingFailed: (Boolean) -> Unit,
) {
    // スレッドの親（窓の外かもしれない）と、返信の最新の 1 ページ。
    LaunchedEffect(messageTable, currentThread, online, visible, threadRetry, threadFromUnreadWindow) {
        if (!online || !visible) return@LaunchedEffect
        loadingFailed(false)
        val table = messageTable ?: return@LaunchedEffect
        val thread = currentThread ?: return@LaunchedEffect
        if (!threadFromUnreadWindow && cachedRoot) {
            table.pageStates.first { it[PageScope.Main]?.loaded == true }
        }
        if (!threadFromUnreadWindow && table.rows.value.none { it.text("id") == thread }) {
            // 親を読み込みながらスレッド画面を表示し、対象行と同様に上限付きで再試行する。
            var found = false
            var tries = 0
            while (!found && tries < MAX_FOCUS_FAILURES) {
                found = table.loadAround(thread)
                if (!found && ++tries < MAX_FOCUS_FAILURES) delay(500L * tries)
            }
            if (!found) {
                loadingFailed(true)
                return@LaunchedEffect
            }
        }
        // 親行は、最初のメインのページが画面に反映されるまで rows に入らない。入るのを待ってから返信を取る。
        if (!threadFromUnreadWindow) table.rows.first { rows -> rows.any { it.text("id") == thread } }
        val replies = PageScope.Replies(thread)
        if (table.pageStates.value[replies]?.loaded != true) table.loadOlder(replies)
    }
}

@Composable
internal fun ReturnToLiveAfterHistorySend(
    table: SyncedTable?, focusRequest: String?, thread: String?,
    hasHistoryWindow: Boolean, showSavedBase: Boolean, lastSend: String?,
    awaitingViewport: Boolean = false,
    returnToLive: () -> Unit,
) {
    val browsingHistory = hasHistoryWindow || showSavedBase
    // 復元中に入力欄を出した時点から送信を追い、保存履歴が開いたときだけ最新へ戻す。
    val sendWhenOpened = remember(table, focusRequest, thread, awaitingViewport || browsingHistory) { lastSend }
    LaunchedEffect(lastSend, browsingHistory, focusRequest) {
        if (browsingHistory && lastSend != null && lastSend != sendWhenOpened) returnToLive()
    }
}
