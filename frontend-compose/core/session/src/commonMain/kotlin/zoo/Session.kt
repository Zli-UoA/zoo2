package zoo

import androidx.compose.runtime.*
import io.ktor.client.*
import io.ktor.client.call.*
import io.ktor.client.request.*
import io.ktor.http.*
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.*
import kotlinx.serialization.json.*

/** 先読みする未読チャンネルの上限。 */
internal const val PREFETCH_UNREAD_LIMIT = 30
/** 先読みする、最近開いた既読チャンネルの上限。 */
internal const val PREFETCH_RECENT_LIMIT = 3
/** 先読みで同時に開く購読の数。 */
internal const val PREFETCH_CONCURRENCY = 2

/** 先読みの対象と、未読があるときの既読位置（ミリ秒）。 */
internal data class PrefetchTarget(val channelId: String, val unreadSince: Long?)

internal data class PrefetchPlan(
    val targets: List<PrefetchTarget>,
    val memberIds: Set<String>,
    val activeChannelId: String?,
    val inMemory: Int,
)

/**
 * 先読みの順: 未読（最近開いたものを先に、残りは既読状態の順）を [PREFETCH_UNREAD_LIMIT] 件まで、
 * 次に最近開いた既読のチャンネルを [PREFETCH_RECENT_LIMIT] 件まで。`recent` は新しい順。
 */
internal fun prefetchTargets(
    recent: List<String>,
    positions: Map<String, ChannelReadPosition>,
    isCandidate: (String) -> Boolean,
): List<PrefetchTarget> {
    val unread = (recent.filter { positions[it]?.hasUnread == true } + positions.filterValues { it.hasUnread }.keys).distinct()
    val unreadSet = unread.toSet()
    return unread.filter(isCandidate).take(PREFETCH_UNREAD_LIMIT).map { PrefetchTarget(it, positions.getValue(it).timestamp) } +
        recent.filter { it !in unreadSet && isCandidate(it) }.take(PREFETCH_RECENT_LIMIT).map { PrefetchTarget(it, null) }
}

/**
 * 未読状態の更新時は待機中の順序だけを変え、進行中の取得は続ける。
 * チャンネルを開いたら画面に引き継ぎ、参加しなくなったチャンネルの取得は中止する。
 */
internal suspend fun runPrefetches(
    plans: Flow<PrefetchPlan>,
    needsPrefetch: (PrefetchTarget) -> Boolean,
    prefetch: suspend (channelId: String, unreadSince: Long?, keepInMemory: Boolean) -> Unit,
) = coroutineScope {
    val finished = MutableStateFlow(0)
    val running = mutableMapOf<String, Job>()
    var currentPlan: PrefetchPlan? = null
    var pending = emptyList<IndexedValue<PrefetchTarget>>()
    combine(plans, finished) { plan, _ -> plan }.collect { plan ->
        running.values.removeAll { it.isCompleted }
        if (currentPlan !== plan) {
            currentPlan = plan
            // 鮮度や取得中の状態で見送っても、件数の上限とメモリに残す順位は変えない。
            pending = plan.targets.withIndex().filter { it.value.channelId !in running && needsPrefetch(it.value) }
            running.forEach { (id, job) ->
                if (id == plan.activeChannelId || id !in plan.memberIds) job.cancel()
            }
        }
        val next = pending.take(PREFETCH_CONCURRENCY - running.size)
        pending = pending.drop(next.size)
        next.forEach { (index, target) ->
            running[target.channelId] = launch {
                prefetch(target.channelId, target.unreadSince, index < plan.inMemory)
            }.also { job -> job.invokeOnCompletion { finished.update { it + 1 } } }
        }
    }
}

data class ChannelReadPosition(val timestamp: Long, val hasUnread: Boolean, val cursor: String? = null)

fun channelReadPositionsCacheKey(config: Config) =
    "zoo-channel-read-positions:v1:${config.apiBaseUrl}:${config.userId}"

fun decodeChannelReadPositions(raw: String): Map<String, ChannelReadPosition> =
    json.parseToJsonElement(raw).jsonObject.mapNotNull { (id, value) ->
        val position = value as? JsonObject ?: return@mapNotNull null
        val timestamp = (position["timestamp"] as? JsonPrimitive)?.longOrNull ?: return@mapNotNull null
        id to ChannelReadPosition(
            timestamp, (position["unread"] as? JsonPrimitive)?.booleanOrNull == true,
            (position["cursor"] as? JsonPrimitive)?.contentOrNull?.takeIf { timestampMillis(it) == timestamp },
        )
    }.toMap()

fun encodeChannelReadPositions(positions: Map<String, ChannelReadPosition>): String = buildJsonObject {
    positions.forEach { (id, position) ->
        put(id, buildJsonObject {
            put("timestamp", position.timestamp)
            put("unread", position.hasUnread)
            position.cursor?.let { put("cursor", it) }
        })
    }
}.toString()

private fun Row.channelReadPosition(): ChannelReadPosition {
    val cursor = text("last_read_at")
    val timestamp = timestampMillis(cursor)
    return ChannelReadPosition(timestamp ?: Long.MIN_VALUE, flag("has_unread"), cursor.takeIf { timestamp != null })
}

fun channelIdFromPath(path: String): String? =
    path
        .substringBefore('?')
        .substringBefore('#')
        .takeIf { it.startsWith("/channels/") }
        ?.removePrefix("/channels/")
        ?.decodeURLPart()

class Session(
    val repo: SessionRepository,
    val scope: CoroutineScope,
    initial: Environment,
    private val restoredBitmaps: DecodedImageCache? = null,
    initialReadPositions: Map<String, ChannelReadPosition>? = null,
    initialJoinedThreads: List<JoinedThread>? = null,
    private val activityPubDisplayDispatcher: CoroutineDispatcher = Dispatchers.Default,
) {
    val homeTimelines = HomeTimelineCache()
    val homeTimelineDiskCache = HomeTimelineDiskCache(repo.platform)
    private val displayReads = SharedReadRequests<Pair<String, Long>, JsonElement>(scope)

    private suspend fun readDisplay(path: String, revision: Long): JsonElement =
        displayReads.read(path to revision) { api.request(path) }

    /** Share a GET within the same account and display revision. The caller publishes its typed window. */
    suspend fun readActivityPub(path: String, displayGeneration: Long): JsonElement {
        require(path == "/api/home" || path.startsWith("/api/home?") || path.startsWith("/api/home/") ||
            path.startsWith("/api/activitypub/"))
        return readDisplay(path, displayGeneration)
    }

    private val publicProfileWrite = Mutex()
    private var publicProfileRevision = 0L

    /** 編集画面を開き直したとき、保存前に始めた GET の内容を新しい初期値にしない。 */
    suspend fun readPublicProfile(): Row {
        while (true) {
            val revision = publicProfileWrite.withLock { publicProfileRevision }
            val profile = readDisplay("/api/activitypub/profile", revision).jsonObject
            if (publicProfileWrite.withLock { revision == publicProfileRevision }) return profile
        }
    }

    suspend fun savePublicProfile(name: String, summary: String): Row = publicProfileWrite.withLock {
        val saved = api.request("/api/activitypub/profile", "PUT",
            obj("display_name" to name, "summary" to summary)).jsonObject
        publicProfileRevision++
        saved
    }

    /** 名簿（users Shape）から読むステータス。アカウントで 1 つのタイマーが期限と復帰時に読み直す。 */
    private val userStatusClock by lazy {
        val users = repo.users
        UserStatusClock(users.displayRows, config.userId, snapshotFlow { env.visible }, scope, users.synchronizedRows)
    }
    val userStatuses: StateFlow<UserStatuses> get() = userStatusClock.statuses

    /**
     * 本人のステータスの編集の可否と初期値。既定の users Shape は本人の行を必ず返す（ゲストでも）ので、今の接続で
     * 受け取った行か端末のキャッシュに本人の行が届くまでは開かない。受け取った行に本人がいなければ未設定とする。
     * 保存の応答を待つ間も開かず、応答の値（名簿に届くまで）から始める。
     */
    val ownUserStatus: StateFlow<OwnUserStatusState> get() = userStatusClock.own

    /**
     * 本人のプロフィールの保存（ステータス・手動の離席・通知の一時停止）を 1 件ずつ送り、先に送った PATCH が後から
     * 完了して、後の保存を上書きしないようにする。
     */
    private val ownProfileWrite = Mutex()

    /**
     * 本人のステータスを保存する。応答（保存済みのプロフィールと版）を、名簿に同じ版以上の行が届くまで表示と編集に使う。
     * [baseRev] は編集を開いたときの版。別の変更が先に保存されていれば、サーバーは書き込まずに 409 を返すので、
     * 現在値を本人の値として受け取り、[UserStatusConflict] を投げる。[USER_STATUS_SAVE_TIMEOUT_MS] で応答がなければ失敗とする
     * （届いたかは分からないので、次の保存も最後に分かった版を送り、届いていれば 409 になる）。
     */
    suspend fun saveUserStatus(status: UserStatus, baseRev: Long?): OwnUserStatus = userStatusClock.saving {
        ownProfileWrite.withLock {
            val users = repo.users
            val before = (users.synchronizedRows.value ?: users.displayRows.value)
                .firstOrNull { it.text("id") == config.userId }?.userStatus()
            val body = JsonObject(status.payload() + listOfNotNull(baseRev?.let { "base_rev" to JsonPrimitive(it) }))
            val response = try {
                api.request("/api/users/me/profile", "PATCH", body, timeoutMillis = USER_STATUS_SAVE_TIMEOUT_MS) as JsonObject
            } catch (failure: ApiException) {
                val current = failure.profileConflict() ?: throw failure
                userStatusClock.saved(current, before)
                failure.conflictProfile()?.let(presence::adoptProfile)
                throw UserStatusConflict(current)
            }
            // 手動の離席・通知の一時停止とその版も、同じ応答から受け取る。
            presence.adoptProfile(response)
            response.ownUserStatus().also { userStatusClock.saved(it, before) }
        }
    }

    /**
     * 在席（docs/user-status.md）。アカウントで 1 つの処理が本人の heartbeat と、表示中の相手の一括照会を受け持つ。
     * Session の終了（ログアウト・アカウントの切り替え）で scope とともに止まる。
     */
    private val presenceState = lazy {
        PresenceHub(config.userId, scope, { path, method, body -> api.request(path, method, body) },
            { kotlin.time.Clock.System.now().toEpochMilliseconds() }, ownProfileWrite, ::sharedChannelForGuest,
            knownRev = { userStatusClock.own.value.current?.rev },
            onProfile = ::adoptPresenceSave,
            heartbeatSend = { body, beforeSend ->
                api.request("/api/presence/heartbeat", "POST", body, beforeSend = beforeSend,
                    timeoutMillis = PRESENCE_HEARTBEAT_TIMEOUT_MS)
            })
    }
    val presence: PresenceHub by presenceState

    /**
     * 手動の離席・通知の一時停止の保存の応答（409 の現在値を含む）も版を進めるので、ステータスの値と版として受け取る。
     * 次のステータスの保存がこの版を `base_rev` に送り、名簿に届くまで古い版の行を使わない。版のない旧サーバーでは渡さない。
     */
    private fun adoptPresenceSave(profile: JsonObject) {
        val saved = profile.ownUserStatus()
        if (saved.rev == null) return
        val users = repo.users
        val before = (users.synchronizedRows.value ?: users.displayRows.value)
            .firstOrNull { it.text("id") == config.userId }?.userStatus()
        userStatusClock.saved(saved, before)
    }

    /**
     * ゲストは相手と共有するチャンネルを照会に添える（サーバーが双方の所属を確かめる）。[candidates]（表示箇所の
     * チャンネル）のうち今も共有しているものを優先する。ゲスト以外は添えない。
     */
    private fun sharedChannelForGuest(userId: String, candidates: List<String>): String? {
        val me = config.userId
        if (repo.users.displayRows.value.firstOrNull { it.text("id") == me }?.flag("is_guest") != true) return null
        return sharedChannel(userId, me, repo.members.rows.value, repo.channels.rows.value,
            repo.channelsWithoutAccess.value, candidates)
    }

    private val pinRevision = MutableStateFlow(0L)

    suspend fun readChannelPins(): JsonElement = readDisplay("/api/channel-pins", pinRevision.value)

    suspend fun setChannelPinned(channelId: String, pinned: Boolean): JsonElement {
        val response = if (pinned) api.request("/api/channel-pins", "POST", obj("channel_id" to channelId))
            else api.request("/api/channel-pins/${channelId.encodeURLParameter()}", "DELETE")
        // 応答に並びがなく取り直すときは、書き込みより前の GET を引き継がない。
        pinRevision.update { it + 1 }
        return response
    }

    fun clearHomeTimelineDiskCache() {
        scope.launch(start = CoroutineStart.UNDISPATCHED) { homeTimelineDiskCache.clear() }
    }

    fun saveHomeTimelineWindow(timeline: String, window: List<Row>, generation: Long, unavailable: Set<String> = emptySet()) {
        scope.launch(start = CoroutineStart.UNDISPATCHED) {
            homeTimelineDiskCache.replace(timeline, window, generation, unavailable)
        }
    }

    var navigationCacheRevision by mutableIntStateOf(0)
        private set

    fun clearNavigationCache() {
        homeTimelines.clear()
        scope.launch(start = CoroutineStart.UNDISPATCHED) {
            platform.revokeActivityPubDisplay(setOf(ActivityPubDisplay.navigation))
        }
        clearHomeTimelineDiskCache()
        val limit = repo.navigationCacheLimit
        repo.navigationCacheLimit = 0
        repo.navigationCacheLimit = limit
        navigationCacheRevision++
    }

    fun setNavigationCacheLimit(limit: Int) {
        homeTimelines.limit = limit.coerceIn(0, 16)
        if (repo.navigationCacheLimit == homeTimelines.limit) return
        repo.navigationCacheLimit = limit
        navigationCacheRevision++
    }

    fun cachedHomeDetail(key: String): List<Row> =
        homeTimelines.get("detail:$key")?.posts.orEmpty()

    fun removeCachedHomeDetail(key: String) = homeTimelines.removeEntry("detail:$key")

    fun cacheHomeDetail(key: String, rows: List<Row>) {
        homeTimelines.save("detail:$key", HomeTimelineSnapshot(rows, false, 0, 0, 0))
    }
    private val inboxState = lazy { NotificationInbox(this) }
    val notificationInbox by inboxState
    internal val accountDetails = mutableMapOf<String, Row>()
    internal val homeComposerState by lazy {
        HomeComposerState(homePreferenceKey(this, "zoo-home-post-settings:v1:"))
    }

    val api
        get() = repo.api

    val platform
        get() = repo.platform

    val config
        get() = repo.config

    var activityPubAvailable by mutableStateOf<Boolean?>(null)
        private set

    var activityPubActor by mutableStateOf<String?>(null)
        private set

    private suspend fun loadActivityPubAvailability() {
        if (!env.online || activityPubAvailable != null) return
        activityPubAvailable = try {
            val status = api.request("/api/activitypub/status") as Row
            activityPubActor = status.text("actor").takeIf { it.isNotBlank() }
            status.flag("enabled")
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            null
        }
    }

    var standardShortcodes by mutableStateOf<Row?>(null)
        private set
    private var standardChecked = 0L
    private val standardMutex = kotlinx.coroutines.sync.Mutex()
    suspend fun loadShortcodes() {
        standardMutex.lock()
        try {
            val now = kotlin.time.Clock.System.now().toEpochMilliseconds()
            if (standardChecked != 0L && now - standardChecked < 3_600_000) return
            val rows = api.request("/api/emoji-shortcodes").jsonObject["shortcodes"]?.jsonObject
            if (rows != null && rows.isNotEmpty()) standardShortcodes = rows
            standardChecked = now
        } finally { standardMutex.unlock() }
    }
    private class AccountDirectory(val rows: List<Row>) {
        val byUsername = rows.associateBy { it.text("username") }
    }
    private var accountDirectory by mutableStateOf(AccountDirectory(emptyList()))
    val accountProfiles get() = accountDirectory.rows
    val mentionProfiles get() = accountDirectory.byUsername

    // 参加者の名前と画像を更新する間隔はアカウントごとに 1 分。最後の画面が離れたら取得も止める。
    val accountProfileUpdates: SharedFlow<Unit> by lazy {
        flow {
            while (currentCoroutineContext().isActive) {
                loadAccountProfiles()
                emit(Unit)
                delay(60_000)
            }
        }.shareIn(scope, SharingStarted.WhileSubscribed())
    }
    private var accountProfilesChecked = 0L
    private val accountProfilesMutex = kotlinx.coroutines.sync.Mutex()
    suspend fun loadAccountProfiles(force: Boolean = false) {
        accountProfilesMutex.lock()
        try {
            val now = kotlin.time.Clock.System.now().toEpochMilliseconds()
            if (!force && accountProfilesChecked != 0L && now - accountProfilesChecked < 60_000) return
            accountProfilesChecked = now
            try {
                val result = api.request("/api/emoji-accounts")
                val previous = accountDirectory
                accountDirectory = withContext(platform.dataDispatcher ?: activityPubDisplayDispatcher) {
                    val rows = result.jsonObject.getValue("accounts").jsonArray.rows()
                    if (rows == previous.rows) previous else AccountDirectory(rows)
                }
            } catch (e: CancellationException) {
                accountProfilesChecked = 0L
                throw e
            }
            catch (e: Exception) {
                // 通信に失敗しても、表示済みのメンションから名前やアバターを外さない。
                if (e is ApiException && e.status in listOf(401, 403)) accountDirectory = AccountDirectory(emptyList())
            }
        } finally { accountProfilesMutex.unlock() }
    }
    var workspaceEmojis by mutableStateOf<List<Row>>(emptyList())
        private set
    var workspaceEmojiLoading by mutableStateOf(false)
        private set
    var workspaceEmojiError by mutableStateOf(false)
        private set
    private var workspaceEmojiChecked by mutableLongStateOf(0L)
    private var workspaceEmojiEtag: String? = null
    private var workspaceEmojiHydrated = false
    private fun workspaceEmojiCacheKey() =
        config.userId.takeIf { it.isNotEmpty() }?.let { "emoji-catalog:v1:${config.apiBaseUrl}:$it" }

    /** 前回の一覧を端末から読み、起動直後でもすぐ表示する（取得済みなら上書きしない）。 */
    private suspend fun hydrateWorkspaceEmojis() {
        if (workspaceEmojiHydrated) return
        workspaceEmojiHydrated = true
        val key = workspaceEmojiCacheKey() ?: return
        try {
            val saved = json.parseToJsonElement(platform.readCache(key) ?: return) as? JsonObject ?: return
            if (workspaceEmojiChecked != 0L) return
            workspaceEmojis = saved["emojis"]?.rows() ?: return
            workspaceEmojiEtag = (saved["etag"] as? JsonPrimitive)?.contentOrNull
            workspaceEmojiChecked = (saved["checked"] as? JsonPrimitive)?.longOrNull ?: 0L
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            // 壊れた保存は無視して、通常どおり取得する。
        }
    }

    private suspend fun saveWorkspaceEmojis() {
        val key = workspaceEmojiCacheKey() ?: return
        try {
            platform.writeCache(
                key,
                obj(
                    "etag" to workspaceEmojiEtag,
                    "checked" to workspaceEmojiChecked,
                    "emojis" to JsonArray(workspaceEmojis),
                ).toString(),
            )
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            // 保存できなくても、メモリのキャッシュで動く。
        }
    }

    fun workspaceEmojiCatalogIsFresh(): Boolean =
        workspaceEmojiCatalogIsFresh(kotlin.time.Clock.System.now().toEpochMilliseconds())

    /** カスタム絵文字はほぼ変わらないので、セッション内では24時間保つ。手動の同期は force で行う。 */
    private val WORKSPACE_EMOJI_FRESH_MS = 24 * 60 * 60 * 1000L
    internal fun workspaceEmojiCatalogIsFresh(now: Long): Boolean =
        workspaceEmojiChecked != 0L && now - workspaceEmojiChecked < WORKSPACE_EMOJI_FRESH_MS

    private var emojiNamesFor: List<Row>? = null
    private var emojiNames: Set<String> = emptySet()
    private val emojiMisses = HashMap<String, String?>()
    private var emojiMissAt = 0L

    /**
     * 表示データにあるのに一覧にない名前は、追加された可能性があるので再検証する。一覧が未取得なら何もしない。
     * 同じETagのまま同じ名前では再試行せず、全体で最短5分間隔にする（進行中の取得にも重ねない）。
     */
    fun noteUnknownEmojis(names: Collection<String>) {
        if (names.isEmpty() || workspaceEmojiChecked == 0L || workspaceEmojiLoading) return
        if (emojiNamesFor !== workspaceEmojis) {
            emojiNamesFor = workspaceEmojis
            emojiNames = workspaceEmojis.flatMapTo(HashSet()) { emoji ->
                listOf(emoji.text("name")) + emoji.array("aliases").mapNotNull { (it as? JsonPrimitive)?.contentOrNull }
            }
        }
        // 連合リアクション（`apub:`）はワークスペースの一覧にないので、再検証の理由にしない。
        val unknown = names.map { it.trim(':') }.filter {
            it.isNotBlank() && !it.startsWith("apub:") && it !in emojiNames && !(emojiMisses.containsKey(it) && emojiMisses[it] == workspaceEmojiEtag)
        }
        if (unknown.isEmpty()) return
        val now = kotlin.time.Clock.System.now().toEpochMilliseconds()
        if (now - emojiMissAt < 5 * 60_000L) return
        emojiMissAt = now
        if (emojiMisses.size > 512) emojiMisses.clear()
        val tried = workspaceEmojiEtag
        unknown.forEach { emojiMisses[it] = tried }
        scope.launch {
            try { loadWorkspaceEmojis(force = true) }
            catch (cancelled: CancellationException) { throw cancelled }
            catch (_: Exception) {
                // 失敗した再検証は確認済みにしない（5分後に同じ名前でやり直せる）。
                unknown.forEach { if (emojiMisses[it] == tried) emojiMisses.remove(it) }
            }
        }
    }

    private val workspaceEmojiMutex = kotlinx.coroutines.sync.Mutex()
    suspend fun loadWorkspaceEmojis(force: Boolean = false, sync: Boolean = false) {
        workspaceEmojiMutex.lock()
        try {
            hydrateWorkspaceEmojis()
            val now = kotlin.time.Clock.System.now().toEpochMilliseconds()
            if (!force && !sync && workspaceEmojiCatalogIsFresh(now)) return
            workspaceEmojiLoading = true
            workspaceEmojiError = false
            try {
                // 同期は共有カタログの再検証も依頼する（バックエンドの60秒ゲートが最短間隔）。
                if (sync) runCatching { api.request("/api/emojis/sync", "POST") }
                var status = 0
                var etag: String? = null
                val body = api.request(
                    "/api/emojis",
                    ifNoneMatch = workspaceEmojiEtag,
                    onResponse = { code, tag -> status = code; etag = tag },
                )
                if (status != 304) {
                    workspaceEmojis = body.rows()
                    workspaceEmojiEtag = etag
                }
                workspaceEmojiChecked = now
                saveWorkspaceEmojis()
            } catch (e: CancellationException) {
                workspaceEmojiChecked = 0L
                throw e
            } catch (e: Exception) {
                workspaceEmojiError = true
                throw e
            } finally { workspaceEmojiLoading = false }
        } finally { workspaceEmojiMutex.unlock() }
    }
    internal val surfaceChanges = MutableSharedFlow<Unit>(extraBufferCapacity = 1, onBufferOverflow = kotlinx.coroutines.channels.BufferOverflow.DROP_OLDEST)
    private var surfaceWatchUntil = 0L
    internal fun watchingSurfaces() = kotlin.time.Clock.System.now().toEpochMilliseconds() < surfaceWatchUntil
    fun invalidateSurfaces() {
        surfaceWatchUntil = kotlin.time.Clock.System.now().toEpochMilliseconds() + 15_000
        surfaceChanges.tryEmit(Unit)
    }
    var env by mutableStateOf(initial)
    var dialog by mutableStateOf<String?>(null)
    var appDetailId by mutableStateOf<String?>(null)
    var thread by mutableStateOf<String?>(null)
    private var membersPanelOpen by mutableStateOf(false)
    private var membersWide by mutableStateOf<Boolean?>(null)
    val membersRequested: Boolean
        get() = query["members"] == "true"

    var membersOpen: Boolean
        get() = if (membersWide == true) membersPanelOpen else membersRequested
        set(value) {
            setMembersOpen(value, membersWide == true)
        }

    var pane by
        mutableStateOf(
            if (
                initial.path.startsWith("/channels/") ||
                    initial.path.startsWith("/notifications") ||
                    isGlobalSearchPath(initial.path) ||
                    isHomePath(initial.path)
            )
                "chat"
            else "sidebar"
        )
    private val toastController =
        NativeToastController(scope).also { it.setVisible(initial.visible) }
    val toastState: NativeToastState?
        get() = toastController.current

    var toast: String?
        get() = toastState?.message
        set(value) {
            if (value == null) dismissToast() else showToast(value, ToastKind.Error)
        }

    fun showToast(
        message: String,
        kind: ToastKind = ToastKind.Default,
        durationMillis: Long? = 4_000L,
    ) = toastController.show(message, kind, durationMillis)

    fun dismissToast(serial: Long? = null) = toastController.dismiss(serial)

    fun setToastHovered(serial: Long, hovered: Boolean) =
        toastController.setHovered(serial, hovered)

    var pending by mutableStateOf<Set<String>>(emptySet())
    private val readPositionsCacheKey = channelReadPositionsCacheKey(config)
    private val restoredReadPositions = initialReadPositions != null
    private val sidebarChanges = MutableStateFlow(0L)
    val joinedThreads = JoinedThreads(
        initial = initialJoinedThreads,
        save = { threads, isCurrent ->
            platform.writeDisplayProjection(joinedThreadsCacheKey, encodeJoinedThreads(threads), isCurrent)
        },
        delete = platform::forgetJoinedThread,
        excluded = repo::sidebarChannelExcluded,
        request = { api.request(it) },
    )

    init {
        repo.onSidebarChannelsChanged = { ids ->
            sidebarChanges.value++
            channelReadPositions = channelReadPositions - ids
            if (ids.isNotEmpty()) joinedThreads.removeChannels(ids)
        }
    }
    private var joinedThreadReaders by mutableIntStateOf(0)
    private val joinedThreadChanges = MutableStateFlow(0L)

    fun retainJoinedThreads(): () -> Unit {
        joinedThreadReaders++
        return { joinedThreadReaders-- }
    }

    fun refreshJoinedThreads() {
        joinedThreadChanges.value++
    }

    private var recentConversationIds by mutableStateOf<List<String>>(emptyList())

    fun noteConversationVisit(id: String) {
        recentConversationIds = (listOf(id) + recentConversationIds.filterNot { it == id }).take(8)
    }

    /** 未読のチャンネルを先に、次に最近開いた既読のチャンネルを先読みする（[prefetchTargets]・[runPrefetches]）。 */
    suspend fun prefetchConversations(
        memberIds: () -> Set<String>,
        activeChannel: () -> String? = { channelId },
        ready: () -> Boolean,
    ) {
        val plans = snapshotFlow {
            // 確認の失敗・タイムアウトでも一覧は復元するが、古い未読だけで購読を始めない。
            val members = if (env.online && env.visible && hasVerifiedReadPositions && repo.navigationCacheLimit > 0)
                memberIds() else emptySet()
            val active = activeChannel()
            val inMemory = (repo.navigationCacheLimit / 2).coerceAtLeast(1)
            val targets = if (members.isNotEmpty() && ready()) {
                prefetchTargets(recentConversationIds, channelReadPositions) { id -> id != active && id in members }
            } else emptyList()
            // 既読状態が同じ応答でも、保存から時間が経った控えは取り直せるようにする。
            Triple(channelReadPollRevision, navigationCacheRevision, PrefetchPlan(targets, members, active, inMemory))
        }.map { it.third }
        runPrefetches(plans, needsPrefetch = { repo.canPrefetchChannel(it.channelId, it.unreadSince) }) { id, unreadSince, keepInMemory ->
            repo.prefetchChannel(id, unreadSince, keepInMemory, activeChannel)
        }
    }

    private suspend fun persistChannelReadPositions(revision: Long) {
        try {
            platform.writeDisplayProjection(readPositionsCacheKey, encodeChannelReadPositions(channelReadPositions)) {
                sidebarChanges.value == revision
            }
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            // Keep using the in-memory projection if the disk is unavailable.
        }
    }

    var channelReadPositionsChecked by mutableStateOf(false)
        private set
    var channelReadPositionsAvailable by mutableStateOf(restoredReadPositions)
        private set
    var channelReadPositions by mutableStateOf(initialReadPositions.orEmpty())
        private set
    private var channelReadPollRevision by mutableIntStateOf(0)
    private val channelReadMutex = Mutex()
    var hasVerifiedReadPositions by mutableStateOf(false)
        private set

    suspend fun markChannelRead(
        channelId: String,
        messageId: String,
        timestamp: Long,
        onReadStart: (ChannelReadPosition) -> Unit = {},
        viewingChannel: () -> Boolean = { this.channelId == channelId && thread == null },
    ) {
        channelReadMutex.withLock {
            val saved = channelReadPositions[channelId] ?: return@withLock
            if (!hasVerifiedReadPositions || timestamp <= saved.timestamp) return@withLock
            if (!env.online || !env.visible || !env.focused) return@withLock
            if (!viewingChannel()) return@withLock
            onReadStart(saved)
            val revision = sidebarChanges.value
            val connection = networkRevision
            val result = api.request(
                "/api/channels/${channelId.encodeURLPathPart()}/read-state",
                "POST",
                obj("message_id" to messageId),
            ).jsonObject.getValue("data").jsonObject.channelReadPosition()
            if (revision != sidebarChanges.value || connection != networkRevision || channelId !in channelReadPositions)
                return@withLock
            channelReadPositions = channelReadPositions + (channelId to result)
            persistChannelReadPositions(revision)
        }
    }
    private val roleLock = Mutex()
    private var roleVersion = 0
    var admins by mutableStateOf<Set<String>?>(null)
        private set
    var protectedAdmins by mutableStateOf<Set<String>>(emptySet())
        private set
    val canAdminister get() = admins?.contains(config.userId) ?: config.isAdmin

    /** 起動と設定画面の同時取得をまとめ、変更中の古い一覧で権限を上書きしない。 */
    suspend fun refreshAdmins(): Boolean {
        val version = roleVersion
        return roleLock.withLock {
            if (version != roleVersion) return@withLock true
            try {
                val result = api.request("/api/users/admins").jsonObject
                protectedAdmins = result.array("protected_user_ids").map { it.jsonPrimitive.content }.toSet()
                admins = result.getValue("user_ids").jsonArray.map { it.jsonPrimitive.content }.toSet()
                roleVersion++
                true
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                false
            }
        }
    }

    suspend fun changeAdmin(id: String, grant: Boolean) = roleLock.withLock {
        val current = checkNotNull(admins)
        check(canAdminister && id !in protectedAdmins && (grant || current.size > 1))
        check((id in current) != grant)
        api.request("/api/users/${id.encodeURLParameter()}/admin", "PATCH", obj("is_admin" to grant))
        admins = if (grant) current + id else current - id
        roleVersion++
    }

    var searchEngine by mutableStateOf("google")
    private val keywordPreferences = lazy { NotificationKeywordPreferences(scope, repo.platform) }
    val notificationKeywords get() = keywordPreferences.value

    private val preferenceState = lazy { SearchPreferencesController(this, scope) }
    val searchPreferences
        get() = preferenceState.value

    var surfaces by mutableStateOf<List<Row>>(emptyList())
    var capabilities by mutableStateOf<JsonObject>(JsonObject(emptyMap()))
    var target by mutableStateOf<String?>(null)
    private val assetClient = HttpClient()
    val assets = mutableMapOf<String, JsonElement>()
    val activityPubNotifications by lazy { ActivityPubNotificationsState(this, activityPubDisplayDispatcher) }
    internal val notificationReads = NotificationReadQueue(this)
    val previews = PreviewLoader(this)
    val attachmentLinks = AttachmentLinks(this)
    val channelId: String?
        get() =
            channelIdFromPath(env.path)

    val contextChannelId: String?
        get() = channelId ?: query["channel"]

    val query: Parameters
        get() = Url("https://zoo.invalid${env.path}").parameters

    fun t(key: String, vararg args: Pair<String, String>): String {
        env.locale
        return platform.translate(key, args.toMap())
    }

    /**
     * 件数で言い回しが変わる文言 (`key_one` / `key_other`)。辞書は複数形ごとにキーを持ち、`translate` は
     * 完全一致で探すので、件数から選んだキーを渡す。`count` は補間にも渡す
     */
    fun tCount(key: String, count: Int, vararg args: Pair<String, String>): String =
        t(pluralKey(key, count), *args, "count" to count.toString())

    fun dayLabel(timestamp: String): String {
        val value = platform.day(timestamp)
        val now = platform.now()
        return when (value) {
            platform.day(now) -> t("dates.today")
            platform.previousDay(now) -> t("dates.yesterday")
            else -> value
        }
    }

    fun navigate(path: String) = platform.navigate(path)

    /**
     * 本文のリンクと埋め込みカードから、アプリ内でチャンネル・メッセージへ移動する。[parentId] は、分かって
     * いればリンク先の返信の親（そのスレッドを開く）。
     */
    fun openChannelLink(target: ChannelLinkTarget, parentId: String?) {
        val next = parentId ?: target.threadId
        // 同じチャンネル内の移動では `update` がスレッドを変えないので、ここで切り替える。
        if (channelId == target.channelId) thread = next
        navigate(channelLinkDestination(target, next, kotlin.time.Clock.System.now().toEpochMilliseconds()))
    }

    fun openApp(id: String) {
        target = null
        appDetailId = id
        dialog = "apps"
    }

    fun run(key: String = platform.uuid(), task: suspend () -> Unit) {
        if (key in pending) return
        pending = pending + key
        scope.launch {
            try {
                task()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                toast =
                    t(
                        when ((e as? ApiException)?.status) {
                            400 -> "common.errors.badRequest"
                            401 -> "common.errors.unauthorized"
                            403 -> "common.errors.forbidden"
                            404 -> "common.errors.notFound"
                            409 -> "common.errors.conflict"
                            429 -> "common.errors.rateLimited"
                            else -> "common.errors.network"
                        }
                    )
            } finally {
                pending = pending - key
            }
        }
    }

    suspend fun asset(path: String): JsonElement =
        assets[path]
            ?: json
                .parseToJsonElement(
                    assetClient.get(endpoint(config.assetsBaseUrl, path)).body<String>()
                )
                .also { assets[path] = it }

    private val imageCache = ImageCache(scope)
    private val bitmapCache = restoredBitmaps ?: DecodedImageCache(scope)
    suspend fun image(url: String, signedAttachment: Boolean = false, cacheKey: String? = null): ByteArray {
        val resolved = if (url.startsWith("/")) endpoint(config.assetsBaseUrl, url) else url
        val key = imageCacheKey(url, signedAttachment, cacheKey)
        requireCurrentImageAccess(url, signedAttachment, cacheKey, key)
        val bytes = imageCache.get(key) {
            val image = if (signedAttachment) platform.attachmentImage(resolved, cacheKey) else platform.image(resolved)
            val loaded = image ?: assetClient.get(resolved).body<ByteArray>()
            requireCurrentImageAccess(url, signedAttachment, cacheKey, key)
            loaded
        }
        requireCurrentImageAccess(url, signedAttachment, cacheKey, key)
        return bytes
    }

    fun cachedImageBitmap(
        url: String, signedAttachment: Boolean = false, cacheKey: String? = null, includeRestoredPreview: Boolean = true,
    ): androidx.compose.ui.graphics.ImageBitmap? {
        if (signedAttachment && cacheKey != null && attachmentLinks.isDenied(cacheKey.substringBeforeLast(':'))) return null
        val key = imageCacheKey(url, signedAttachment, cacheKey)
        return bitmapCache.getIfPresent(key)
            ?: bitmapCache.getPreviewIfPresent(key)
            ?: if (includeRestoredPreview) bitmapCache.getRestoredPreviewIfPresent(key) else null
    }

    private class AttachmentPreviewMiss : Exception()

    suspend fun cachedAttachmentBitmap(cacheKey: String): androidx.compose.ui.graphics.ImageBitmap? {
        cachedImageBitmap("", signedAttachment = true, cacheKey = cacheKey, includeRestoredPreview = false)?.let { return it }
        val key = imageCacheKey("", true, cacheKey)
        return try {
            val bitmap = bitmapCache.preview(key) {
                requireCurrentImageAccess("", true, cacheKey, key)
                val bytes = platform.cachedAttachmentPreview(cacheKey) ?: throw AttachmentPreviewMiss()
                decodeImage("", cacheKey, bytes)
            }
            requireCurrentImageAccess("", true, cacheKey, key)
            bitmap
        } catch (_: AttachmentPreviewMiss) {
            null
        }
    }

    private suspend fun decodeImage(url: String, attachmentKey: String?, bytes: ByteArray): androidx.compose.ui.graphics.ImageBitmap =
        try {
            platform.imageFrames(bytes).first()
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (failure: Exception) {
            platform.discardUndecodableImage(url, attachmentKey, bytes)
            throw failure
        }

    private fun imageCacheKey(url: String, signedAttachment: Boolean, cacheKey: String?): String {
        val resolved = if (url.startsWith("/")) endpoint(config.assetsBaseUrl, url) else url
        if (!signedAttachment) return resolved
        val version = cacheKey?.let { attachmentLinks.accessVersion(it.substringBeforeLast(':')) } ?: 0L
        return if (cacheKey == null) "attachment:$resolved" else DecodedImageCache.attachmentKey(version, cacheKey)
    }

    private fun requireCurrentImageAccess(url: String, signedAttachment: Boolean, cacheKey: String?, key: String) {
        if (!signedAttachment || cacheKey == null) return
        if (attachmentLinks.isDenied(cacheKey.substringBeforeLast(':')) || key != imageCacheKey(url, true, cacheKey)) {
            throw ApiException(403)
        }
    }

    /** Static images use the same platform decoder as attachments and animated media. */
    suspend fun imageBitmap(
        url: String, signedAttachment: Boolean = false, retry: Boolean = false, cacheKey: String? = null,
    ): androidx.compose.ui.graphics.ImageBitmap {
        val key = imageCacheKey(url, signedAttachment, cacheKey)
        requireCurrentImageAccess(url, signedAttachment, cacheKey, key)
        val bitmap = bitmapCache.get(key) {
            requireCurrentImageAccess(url, signedAttachment, cacheKey, key)
            val bytes = if (!retry) image(url, signedAttachment, cacheKey) else {
                val resolved = if (url.startsWith("/")) endpoint(config.assetsBaseUrl, url) else url
                imageCache.remove(key)
                (if (signedAttachment) platform.attachmentImage(resolved, cacheKey, retry = true) else platform.refreshImage(resolved))
                    ?: assetClient.get(resolved) { header("Cache-Control", "no-cache") }.body()
            }
            val resolved = if (url.startsWith("/")) endpoint(config.assetsBaseUrl, url) else url
            val decoded = decodeImage(resolved, cacheKey.takeIf { signedAttachment }, bytes)
            requireCurrentImageAccess(url, signedAttachment, cacheKey, key)
            decoded
        }
        requireCurrentImageAccess(url, signedAttachment, cacheKey, key)
        return bitmap
    }

    private var sidebarReconnectRevision by mutableIntStateOf(0)
    internal var networkRevision by mutableIntStateOf(0)
        private set

    fun update(next: Environment, reconnect: Boolean = false): Unit = androidx.compose.runtime.snapshots.Snapshot.withMutableSnapshot {
        val old = env
        env = next
        // 背面では Compose のフレームが止まるので、画面のオン・オフなどを待たずに在席の処理へ渡す。
        if (presenceState.isInitialized()) presence.update(next.online, next.visible, next.interactive)
        toastController.setVisible(next.visible)
        if (old.path.substringBefore('?') != next.path.substringBefore('?')) {
            // アプリ内のリンクで別のチャンネルのスレッドを開くときは、移動先のパスで決まる。
            thread = linkedThread(next.path)
            pane =
                if (
                    channelId != null ||
                        next.path.startsWith("/notifications") ||
                        isGlobalSearchPath(next.path) ||
                        isHomePath(next.path)
                )
                    "chat"
                else "sidebar"
        }
        if (next.online && (reconnect || !old.online)) {
            hasVerifiedReadPositions = false
            channelReadPositionsChecked = false
        }
        if (reconnect && old.online && old.visible && next.online && next.visible) sidebarReconnectRevision++
        if (next.online && (reconnect || !old.online || (!old.visible && next.visible))) {
            if (inboxState.isInitialized()) notificationInbox.reset()
            networkRevision++
            repo.refresh(reconnect = true, activeChannelId = platform.activeChannelId(next))
        }
    }

    private val translationClient = lazy {
        TranslationClient(api, scope, ::translationAllowed, repo::observeEncryption) { toast = t(it) }
    }
    val translations by translationClient

    private fun translationAllowed(id: String): Boolean {
        if (!platform.messageTranslationEnabled || !env.visible || !env.online ||
            currentEncryptionRecords != EncryptionRecords.Loaded) return false
        val channel = repo.channels.connectionRows.value?.firstOrNull { it.text("id") == id } ?: return false
        return !repo.hasLoadedCiphertext(id) && channel.text("encrypted") in setOf("false", "0", "f") &&
            !channel.present("deleted_at") && !channel.text("channel_name").startsWith("edm:") && !isEncryptedChannel(id)
    }

    private val encryptedChannels get() = repo.encryptedChannels

    /** 端末の暗号化履歴だけが変わったときも、共有ショートカットを更新する。 */
    fun recordedEncryptedIds(): Flow<Set<String>> = snapshotFlow { encryptedChannels.snapshot() }

    suspend fun rememberEncryptedChannel(id: String) = encryptedChannels.remember(listOf(id))

    private val encryptionRecordsLoader by lazy {
        EncryptionRecordsLoader(scope, { encryptedChannels.loaded }, ::loadEncryptionRecords)
    }

    /** 端末の暗号化チャンネルの記録の、いまの読み込み状態。 */
    val currentEncryptionRecords: EncryptionRecords get() = encryptionRecordsLoader.current()

    /** 端末の暗号化チャンネルの記録を読み込みながら、状態を返す（本文を出す前の確認に使う）。 */
    fun encryptionRecords(): Flow<EncryptionRecords> = encryptionRecordsLoader.states()

    fun retryEncryptionRecords() = encryptionRecordsLoader.retry()

    private suspend fun loadEncryptionRecords(): Boolean =
        try {
            encryptedChannels.remember()
            true
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            false
        }

    suspend fun requirePlaintextChannel(id: String) {
        encryptedChannels.remember()
        check(!isEncryptedChannel(id)) { "e2ee.downgraded" }
    }

    /** 作成前に UUID と暗号化の指定を保存し、応答の格下げも拒否する。 */
    suspend fun createChannel(body: Row): JsonElement {
        val id = body.text("id").ifEmpty { platform.uuid() }
        val requested = body.flag("is_private") && body.flag("encrypted")
        if (requested) rememberEncryptedChannel(id)
        val result = repo.channels.write(api, "/api/channels", "POST", JsonObject(body + ("id" to JsonPrimitive(id))))
        if (requested) verifyEncryptedCreation(result, id)
        return result
    }

    /** 開いていた DM だけを切り替え、Shape が届く前から同じ ID の平文送信を防ぐ。 */
    suspend fun encryptDm(channelId: String) {
        // 応答が失われても、再起動後に同期前の行を信じて平文で送らない。
        encryptedChannels.remember()
        val token = platform.uuid()
        val result = try {
            api.request("/api/channels/${channelId.encodeURLParameter()}/encrypt", "POST",
                beforeSend = { encryptedChannels.setPending(token, channelId) })
        } catch (failure: ApiException) {
            if (failure.status in 400..499 && failure.status != 408) {
                withContext(NonCancellable) { encryptedChannels.setPending(token, null) }
            }
            throw failure
        }
        val row = result.jsonObject.getValue("data").jsonObject
        check(row.text("id") == channelId && row.flag("encrypted")) { "e2ee.downgraded" }
        rememberEncryptedChannel(channelId)
        encryptedChannels.setPending(token, null)
    }

    suspend fun createDm(targets: Set<String>, encrypted: Boolean, expectedEncryptedId: String? = null): Row {
        val id = platform.uuid()
        if (expectedEncryptedId != null) rememberEncryptedChannel(expectedEncryptedId)
        if (encrypted) rememberEncryptedChannel(id)
        val result = api.request("/api/dms", "POST", buildJsonObject {
            put("id", id)
            put("target_user_ids", JsonArray(targets.map(::JsonPrimitive)))
            if (encrypted) put("encrypted", true)
        })
        if (encrypted) verifyEncryptedCreation(result, id)
        val row = result.jsonObject.getValue("data").jsonObject
        if (expectedEncryptedId != null) {
            check(row.text("id") == expectedEncryptedId && row.flag("encrypted")) { "e2ee.downgraded" }
        }
        // 平文要求でも既存の暗号化 DM が返ったときは、Shape の反映を待たずに暗号化チャンネルとして記録する。
        if (!encrypted && row.indicatesEncryption()) {
            row.text("id").takeIf(String::isNotBlank)?.let { rememberEncryptedChannel(it) }
            check(row.flag("encrypted")) { "e2ee.downgraded" }
        }
        return row
    }

    private suspend fun verifyEncryptedCreation(result: JsonElement, requestedId: String) {
        val row = (result as? JsonObject)?.get("data") as? JsonObject ?: error("e2ee.downgraded")
        val id = row.text("id").ifEmpty { requestedId }
        // 既存の 1 対 1 DM が返る場合も、応答を信用する前に暗号化指定を記録する。
        rememberEncryptedChannel(id)
        check(row.flag("encrypted")) { "e2ee.downgraded" }
    }

    fun start() {
        if (isPublicProfilePath(env.path)) return
        scope.launch {
            var initialCheck = true
            // ActivityPub が使えるかはホームの投稿でだけ使う。ホームを隠しているあいだは問い合わせない。
            snapshotFlow { Triple(env.online, env.visible, env.homeVisible) }.first { (online, visible, homeVisible) ->
                if (homeVisible && online && (initialCheck || visible)) {
                    loadActivityPubAvailability()
                }
                if (homeVisible) initialCheck = false
                activityPubAvailable != null
            }
        }
        scope.launch {
            repo.channels.rows.collect { rows ->
                try { encryptedChannels.remember(rows.filter { it.indicatesEncryption() }.map { it.text("id") }) }
                catch (failure: CancellationException) { throw failure }
                catch (_: Exception) { toast = t("common.writeError") }
            }
        }
        activityPubNotifications.ensureLoaded()
        scope.launch {
            // 設定で「ホームを表示」を切り替えたら、ActivityPub の通知の取得と購読を止める・取り直す。
            snapshotFlow { env.homeVisible }.drop(1).collect { activityPubNotifications.homeVisibilityChanged() }
        }
        searchPreferences.ensureLoaded()
        pane =
            if (
                channelId != null ||
                    env.path.startsWith("/notifications") ||
                    isGlobalSearchPath(env.path) ||
                    isHomePath(env.path)
            )
                "chat"
            else "sidebar"
        scope.launch {
            if (!restoredReadPositions) {
                val revision = sidebarChanges.value
                try {
                    val cached = platform.readCache(readPositionsCacheKey)?.let(::decodeChannelReadPositions)
                    if (cached != null && revision == sidebarChanges.value) {
                        channelReadPositions = cached
                        channelReadPositionsAvailable = true
                    }
                } catch (e: CancellationException) {
                    throw e
                } catch (_: Exception) { }
            }
            var readAttemptConnection = networkRevision
            pollWhileVisible(
                snapshotFlow { env.online && env.visible },
                changes = merge(
                    snapshotFlow { sidebarReconnectRevision }.drop(1).map { Unit },
                    sidebarChanges.drop(1).map { Unit },
                ),
                interval = 10_000,
                onTimeout = {
                    if (readAttemptConnection == networkRevision) channelReadPositionsChecked = true
                },
            ) {
                val connection = networkRevision
                readAttemptConnection = connection
                try {
                    channelReadMutex.withLock {
                        val revision = sidebarChanges.value
                        val positions = api.request("/api/channel-read-states").rows()
                            .filterNot { repo.sidebarChannelExcluded(it.text("channel_id")) }
                            .associate { it.text("channel_id") to it.channelReadPosition() }
                        if (revision == sidebarChanges.value && connection == networkRevision) {
                            val changed = !channelReadPositionsAvailable || positions != channelReadPositions
                            channelReadPositions = positions
                            channelReadPositionsAvailable = true
                            hasVerifiedReadPositions = true
                            channelReadPollRevision++
                            // 確認済みの既読位置は、端末への保存を待たず先読みの条件に使う。
                            channelReadPositionsChecked = true
                            if (changed) persistChannelReadPositions(revision)
                        }
                    }
                } catch (e: CancellationException) {
                    throw e
                } catch (_: Exception) {
                    // Keep the last successful read positions while the network is unavailable.
                }
                if (connection == networkRevision) channelReadPositionsChecked = true
                capabilities = json.parseToJsonElement(platform.invoke("capabilities")).jsonObject
                false
            }
        }
        scope.launch {
            pollWhileVisible(
                snapshotFlow { joinedThreadReaders > 0 && env.online && env.visible },
                changes = merge(
                    snapshotFlow { sidebarReconnectRevision }.drop(1).map { Unit },
                    joinedThreadChanges.drop(1).map { Unit },
                    sidebarChanges.drop(1).map { Unit },
                ),
                interval = 60_000,
                attemptTimeout = 120_000,
            ) {
                joinedThreads.refresh()
                true
            }
        }
        scope.launch { refreshAdmins() }
        presence.start(env.online, env.visible, env.interactive)
        scope.launch {
            snapshotFlow { Triple(env.online, env.visible, env.interactive) }
                .collect { (online, visible, interactive) -> presence.update(online, visible, interactive) }
        }
        scope.launch {
            pollWhileVisible(snapshotFlow { env.online && env.visible }, surfaceChanges, 2000, 30000) {
                surfaces = api.request("/api/app-surfaces").rows()
                surfaces.isNotEmpty() || watchingSurfaces()
            }
        }
    }

    suspend fun send(
        channel: String,
        content: String,
        parent: String?,
        commandAppId: String? = null,
        attachmentIds: List<String> = emptyList(),
        sensitiveAttachmentIds: List<String> = emptyList(),
        /** 暗号化チャンネルの添付（[uploadEncryptedAttachment] の戻り値）。平文チャンネルでは使わない。 */
        encryptedAttachments: List<JsonObject> = emptyList(),
        messageId: String = platform.uuid(),
        onAccepted: (() -> Unit)? = null,
        onParentResolved: (String, String) -> Unit = { from, to -> if (thread == from) thread = to },
        /**
         * 登録済みスラッシュコマンドの API の要求を始める直前（認証ヘッダーを得たあと）に呼ぶ。以後に応答を失うと、コマンドが
         * 実行されたかは分からない。ここで投げると要求は送らない（送れなかった失敗として扱う）。
         */
        onCommandRequest: (suspend () -> Unit)? = null,
        /**
         * コマンドの API が 4xx（404 で通常の投稿へ切り替える場合を除く）を返したときに呼ぶ。サーバーはアプリへの配信を
         * 1 つのトランザクションの最後に積むので、4xx はコマンドを実行する前に断ったもの（同名コマンドの競合の 409 など）。
         * [onCommandRequest] を待つ間にチャンネルが暗号化と分かり、要求を始めなかったときも呼ぶ（コマンドは実行されていない）。
         */
        onCommandRejected: (suspend () -> Unit)? = null,
        /** スラッシュコマンドが見つからず（404）、同じ本文を `messageId` の通常の投稿として送り直す直前に呼ぶ。 */
        onCommandFallback: (suspend () -> Unit)? = null,
    ): Boolean {
        try { encryptedChannels.remember() }
        catch (failure: CancellationException) { throw failure }
        catch (_: Exception) { toast = t("common.writeError"); return false }
        if (isEncryptedChannel(channel)) {
            // 観測済みの設定も、本文を送る前に保存する。
            try { encryptedChannels.remember() }
            catch (failure: CancellationException) { throw failure }
            catch (_: Exception) { toast = t("common.writeError"); return false }
            val encryption = platform.messageEncryption
            if (encryption == null || attachmentIds.isNotEmpty() || commandAppId != null) {
                toast = t("e2ee.sendUnavailable")
                return false
            }
            return try {
                val users = repo.users.rows.value.map { it.text("id") to it.text("user_name") }
                encryption.send(channel, messageId, parent, content, encryptedMentions(content, users), encryptedAttachments)
                true
            } catch (failure: CancellationException) { throw failure }
            catch (failure: Exception) {
                // 暗号化チャンネルでも、参加が必要なスレッドへの返信は、参加を案内する。
                toast = t(sendFailureKey(parent, failure, encrypted = true))
                false
            }
        }
        if (encryptedAttachments.isNotEmpty()) { toast = t("common.writeError"); return false }
        val command = slashCommand(content)
        if (command != null && attachmentIds.isEmpty()) {
            try {
                val body = buildJsonObject {
                    put("channel_id", channel)
                    if (commandAppId == null) put("text", command.groupValues[2])
                    else {
                        put("kind", "command")
                        put("name", command.groupValues[1])
                        put("values", obj("text" to command.groupValues[2]))
                    }
                }
                api.request(
                    if (commandAppId == null) "/api/apps/commands/${command.groupValues[1]}"
                    else "/api/apps/${commandAppId.encodeURLParameter()}/invoke",
                    "POST",
                    body,
                    beforeSend = {
                        onCommandRequest?.invoke()
                        // 待つ間（端末への書き込みなど）に暗号化と分かったチャンネルへは、平文のコマンドを送らない。
                        // 最後に待ったあと、要求を始める直前に確かめる。要求を始めなかったので、実行されていないと知らせる。
                        if (isEncryptedChannel(channel)) {
                            onCommandRejected?.invoke()
                            throw ChannelEncryptedBeforeRequest()
                        }
                    },
                )
                invalidateSurfaces()
                return true
            } catch (e: CancellationException) {
                throw e
            } catch (e: ChannelEncryptedBeforeRequest) {
                toast = t("apps.actionError")
                return false
            } catch (e: Exception) {
                if (commandAppId != null || (e as? ApiException)?.status != 404) {
                    if ((e as? ApiException)?.status in 400..499) onCommandRejected?.invoke()
                    toast = t("apps.actionError")
                    return false
                }
                onCommandFallback?.invoke()
                // 待つ間に暗号化と分かったチャンネルへは、平文の通常の投稿として送らない（送り直すと暗号化して送る）。
                if (isEncryptedChannel(channel)) {
                    toast = t("common.writeError")
                    return false
                }
            }
        }
        val id = messageId
        val row = buildJsonObject {
            put("id", id)
            put("channel_id", channel)
            put("user_id", config.userId)
            put("content", content)
            put("created_at", platform.now())
            put("parent_id", parent?.let(::JsonPrimitive) ?: JsonNull)
            put("deleted_at", JsonNull)
            put("updated_at", JsonNull)
        }
        val body = buildJsonObject {
            put("id", id)
            put("channel_id", channel)
            put("content", content)
            parent?.let { put("parent_id", it) }
            if (attachmentIds.isNotEmpty())
                put("attachment_ids", JsonArray(attachmentIds.map(::JsonPrimitive)))
            if (sensitiveAttachmentIds.isNotEmpty()) put("sensitive_attachment_ids", JsonArray(sensitiveAttachmentIds.map(::JsonPrimitive)))
        }
        return try {
            val result = repo.messages(channel).write(api, "/api/messages", "POST", body, row, onAccepted = onAccepted,
                // 初回の同期・認証ヘッダーを待つ間に暗号化と分かったチャンネルへは、平文の本文を送らない。最後に待ったあと、
                // 要求を始める直前に確かめる（送り直すと暗号化して送る）。
                beforeSend = { if (isEncryptedChannel(channel)) throw ChannelEncryptedBeforeRequest() })
            // 移行中、未移行の子スレッドへの返信はサーバーで最上位の親へ正規化される。
            // 開いているスレッドを確定した親へ移し、送った返信が画面から外れないようにする。
            val resolved = ((result as? JsonObject)?.get("data") as? JsonObject)
                ?.get("parent_id")?.jsonPrimitive?.contentOrNull
            if (parent != null && resolved != null && resolved != parent) onParentResolved(parent, resolved)
            true
        } catch (e: CancellationException) {
            throw e
        } catch (_: ChannelEncryptedBeforeRequest) {
            toast = t("common.writeError")
            false
        } catch (e: Exception) {
            // 参加が必要なスレッドへの返信は、参加（スレッドの「参加する」）を案内する。
            toast = t(sendFailureKey(parent, e, encrypted = false))
            false
        }
    }

    /** コマンドの要求・平文の投稿を始める直前に、チャンネルが暗号化と分かった（平文の要求を送らない）。 */
    private class ChannelEncryptedBeforeRequest : Exception()

    /** 暗号化チャンネルか。Channels の Shape の行の `encrypted` で決める。 */
    /**
     * チャンネル一覧から暗号化チャンネルの ID を 1 回の走査で求める（行の `encrypted` と、これまでに確認した ID）。
     * 一覧の全行に [isEncryptedChannel] を呼ぶと、行ごとに一覧を走査することになる。
     */
    fun encryptedChannelIds(channels: List<Row>): Set<String> = channels.mapNotNullTo(mutableSetOf()) { row ->
        val id = row.text("id")
        if (row.indicatesEncryption()) encryptedChannels.observe(id)
        id.takeIf { it.isNotBlank() && encryptedChannels.contains(it) }
    }

    fun isEncryptedChannel(channel: String): Boolean {
        if (isEncryptedChannel(repo.channels.rows.value, channel)) encryptedChannels.observe(channel)
        return encryptedChannels.contains(channel)
    }

    fun configureMembersLayout(wide: Boolean) {
        if (membersWide != wide) {
            membersWide = wide
            membersPanelOpen = false
        }
    }

    private fun membersPath(open: Boolean): String =
        URLBuilder("https://zoo.invalid${env.path}")
            .apply {
                parameters.remove("members")
                if (open) parameters.append("members", "true")
            }
            .buildString()
            .removePrefix("https://zoo.invalid")

    fun removeMembersRequest() {
        if (membersRequested) platform.replace(membersPath(false))
    }

    fun setMembersOpen(open: Boolean, wide: Boolean) {
        configureMembersLayout(wide)
        if (wide) {
            membersPanelOpen = open
            return
        }
        val channel = channelId ?: return
        if (membersRequested == open) return
        if (open) {
            platform.navigate(
                membersPath(true),
                JsonObject(env.historyState + ("zooMembersParent" to JsonPrimitive(channel))),
            )
        } else if (
            env.historyState.text("zooMembersParent") == channel &&
                (env.historyState.text("__TSR_index").toIntOrNull() ?: 0) > 0
        ) {
            platform.action("back")
        } else {
            platform.replace(membersPath(false))
        }
    }

    fun openThread(id: String, wide: Boolean) {
        thread = id
        if (wide) setMembersOpen(false, true)
    }

    fun openMembers(wide: Boolean) {
        configureMembersLayout(wide)
        setMembersOpen(!membersOpen, wide)
        if (membersOpen && wide) thread = null
    }

    private val homeLiveState = lazy { HomeLive(this) }
    val homeLive: HomeLive
        get() = homeLiveState.value

    fun close() {
        displayReads.close()
        if (translationClient.isInitialized()) translations.close()
        if (homeLiveState.isInitialized()) homeLiveState.value.close()
        notificationReads.close()
        activityPubNotifications.close()
        toastController.close()
        if (preferenceState.isInitialized()) preferenceState.value.close()
        if (keywordPreferences.isInitialized()) keywordPreferences.value.close()
        homeTimelines.clear()
        if (inboxState.isInitialized()) notificationInbox.close()
        accountDetails.clear()
        if (restoredBitmaps == null) bitmapCache.close()
        imageCache.close()
        assetClient.close()
        if (presenceState.isInitialized()) presence.stop()
        repo.close()
    }
}

fun String.decodeURLPart(): String = decodeURLQueryComponent()

/**
 * 返信の送信に失敗したときの、案内の翻訳キー。参加行があるスレッドへ、参加せずに返信したとき
 * （[requiresThreadJoin]）は、平文でも暗号化チャンネルでも、参加を案内する（親のない投稿には出さない）。
 * 暗号化の送信が投げる `e2ee.` で始まる理由は、暗号化チャンネルのときだけ、そのまま使う。
 */
internal fun sendFailureKey(parent: String?, failure: Exception, encrypted: Boolean): String {
    if (parent != null && failure is ApiException && failure.requiresChannelJoin) return "threads.joinChannelToReply"
    if (parent != null && failure is ApiException && failure.requiresThreadJoin) return "threads.joinToReply"
    if (encrypted) return failure.message?.takeIf { it.startsWith("e2ee.") } ?: "common.writeError"
    return "common.writeError"
}

/** 件数に合う複数形のキー (`key_one` / `key_other`) */
fun pluralKey(key: String, count: Int): String = "${key}_${if (count == 1) "one" else "other"}"

private val slashCommandPattern = Regex("^/([a-zA-Z0-9_-]+)(?:\\s+([\\s\\S]*))?$")

/**
 * `/name 引数` の形の本文。添付がなければ [Session.send] は登録済みスラッシュコマンドとして送る（`groupValues[1]` が名前、
 * `groupValues[2]` が引数）。コマンドの API は送信 ID を使わないので、元の ID ではサーバーで実行されたかを確かめられない。
 */
fun slashCommand(content: String): MatchResult? = slashCommandPattern.matchEntire(content.trim())
