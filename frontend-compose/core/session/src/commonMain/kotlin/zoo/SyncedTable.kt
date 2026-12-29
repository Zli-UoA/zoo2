package zoo

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.serialization.json.JsonElement

/** 画面が購読するデータと操作。同期の接続、保存、再接続の管理は実装が引き受ける。 */
abstract class SyncedTable {
    abstract val replicatedRows: StateFlow<List<Row>>
    abstract val cachedMainPage: StateFlow<PageState?>
    /** Only committed network snapshots; cache loads, resets and failures never publish here. */
    abstract val synchronizedRows: StateFlow<List<Row>?>
    abstract val optimisticChanges: StateFlow<Map<String, Row?>>
    abstract val rows: StateFlow<List<Row>>
    /** 表示専用。今の接続での参加確認には connectionRows を使う。 */
    abstract val displayRows: StateFlow<List<Row>>
    /** 複数の表から一画面を作るための入力。未着と確定した空を区別する。 */
    abstract val displaySources: StateFlow<DisplaySources<List<Row>>>
    abstract val loading: StateFlow<Boolean>
    abstract val error: StateFlow<Throwable?>
    abstract val initialSyncReady: StateFlow<Boolean>
    /**
     * 今の接続でサーバーに追いついた行（on-demand でない表だけ）。追いつくまでは null。
     * 再接続（`refresh(reconnect = true)`）を始めたとき・Shape が取り直し（must-refetch）を求めたとき・同期が失敗したときに
     * null へ戻し、その接続（取り直しならその世代）で追いついたら入れる。
     * 切断前の行を「今の状態」として使ってはいけない判定（送信待ちの照合など）に使う。
     */
    abstract val connectionRows: StateFlow<List<Row>?>
    abstract val initialPageFailed: StateFlow<Boolean>
    abstract val persistenceError: StateFlow<Boolean>
    abstract val pageStates: StateFlow<Map<PageScope, PageState>>
    abstract val pageGeneration: StateFlow<Int>
    abstract val messageBatch: StateFlow<MessageBatch>

    // Pages belong to a reader. All readers still receive changes from this table's single subscription.
    class HistoryReader(val restoresViewport: Boolean = false) {
        internal val currentHistory = MutableStateFlow<MessageHistoryWindow?>(null)
        val window = currentHistory.asStateFlow()
        internal val currentViewport = MutableStateFlow<ConversationViewport?>(null)
        internal val currentVisit = MutableStateFlow(0L)
        fun clear() {
            currentVisit.update { it + 1 }
            currentHistory.value = null
            currentViewport.value = null
        }
    }
    protected val defaultReader = HistoryReader()
    val messageHistory = defaultReader.window

    protected val HistoryReader.history get() = currentHistory
    protected val HistoryReader.viewport get() = currentViewport
    protected val HistoryReader.visit get() = currentVisit

    abstract suspend fun awaitTxId(txid: String, timeout: Long = 15_000)
    abstract fun attachHistory(reader: HistoryReader): () -> Unit
    abstract fun displayCacheGeneration(syncGeneration: Int): Long?
    abstract suspend fun retainOlderViewport(scope: PageScope, position: ConversationViewport, page: PageState)
    abstract suspend fun loadOlder(scope: PageScope): Boolean
    abstract suspend fun loadAround(id: String): Boolean
    abstract suspend fun lookupMessage(id: String): Result<Boolean>
    abstract suspend fun unreadWindow(
        cursor: String?, readerId: String, reader: HistoryReader = defaultReader,
        viewport: Row? = null, savedBoundary: String? = null,
    ): UnreadWindowResult?
    abstract suspend fun openMessageHistory(
        target: Row, reader: HistoryReader = defaultReader, focusedId: String? = null,
        onMissingAnchor: suspend () -> Unit = {},
    ): MessageHistoryWindow?
    abstract fun saveHistoryViewport(reader: HistoryReader, window: MessageHistoryWindow, position: ConversationViewport)
    abstract suspend fun loadMessageHistoryPage(window: MessageHistoryWindow, newer: Boolean, reader: HistoryReader = defaultReader)
    abstract suspend fun write(
        api: RequestApi,
        path: String,
        method: String,
        body: JsonElement? = null,
        row: Row? = null,
        key: String? = row?.let(::rowKey),
        onAccepted: (() -> Unit)? = null,
        /** 初回の同期と認証ヘッダーを待ったあと、HTTP の要求を始める直前に呼ぶ（[RequestApi.request] の `beforeSend`）。 */
        beforeSend: (suspend () -> Unit)? = null,
    ): JsonElement
    abstract fun close()
    abstract fun refresh(reconnect: Boolean = false)
}
