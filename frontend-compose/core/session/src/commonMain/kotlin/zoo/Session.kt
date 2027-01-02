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
    private val forwards = lazy { createForwardedMessages(this) }
    val forwardedMessages by forwards
    val bubbleEntries by lazy { bubbleEntries(this) }
    val profileFollows = ProfileFollows(this)
    val activityPubAccess = ActivityPubAccess(this)
    val homeTimelines = HomeTimelineCache(scope, repo.platform.dataDispatcher)
    val homeTimelineDiskCache = HomeTimelineDiskCache(repo.platform)
    private data class DisplayKey(
        val path: String, val connection: Int, val revision: Long, val etag: String?, val selection: Row?,
    )
    internal class DisplayResponse(val body: JsonElement, val reusable: Boolean, val status: Int, val etag: String?)
    private val displayReads = SharedReadRequests<DisplayKey, DisplayResponse>(scope)

    /** 同じログイン、接続、取得条件の GET だけを共有する。応答の保持と失効は各表示データの所有者が行う。 */
    suspend fun readDisplay(path: String, revision: Long = 0): JsonElement = displayResponse(path, revision).body

    /** 投稿と通知の選択読み取りは ID 群・表示条件も一致するときだけ共有。更新操作の POST は受け付けない。 */
    suspend fun readEntries(path: String, selection: Row, revision: Long): List<Row> {
        require(path == "/api/home/entries" || path == "/api/activitypub/notifications/entries")
        val response = displayResponse(path, revision, selection = selection).body
        return prepareDisplay {
            if (path == "/api/home/entries") response.confirmedRows()
            else response.jsonObject.getValue("items").confirmedRows()
        }
    }

    internal suspend fun displayResponse(
        path: String, revision: Long, etag: String? = null, selection: Row? = null,
    ): DisplayResponse {
        require(path.startsWith("/api/"))
        val key = DisplayKey(path, networkRevision, revision, etag, selection)
        val response = try {
            displayReads.read(key) {
                var reusable = true
                var status = 200
                var received: String? = null
                val body = api.request(path, if (selection == null) "GET" else "POST", selection,
                    ifNoneMatch = etag, onNoStore = { reusable = false },
                    onResponse = { code, tag -> status = code; received = tag })
                DisplayResponse(body, reusable, status, received)
            }
        } catch (failure: Exception) {
            currentCoroutineContext().ensureActive()
            if (failure is CancellationException || key.connection == networkRevision) throw failure
            // 以前の接続で返った拒否で、新しい接続の控えを消さない。
            throw IllegalStateException("Display connection changed")
        }
        currentCoroutineContext().ensureActive()
        check(key.connection == networkRevision) { "Display connection changed" }
        return response
    }

    /** Share a GET within the same account and display revision. The caller publishes its typed window. */
    suspend fun readActivityPub(path: String, displayGeneration: Long): JsonElement {
        require(path == "/api/home" || path.startsWith("/api/home?") || path.startsWith("/api/home/") ||
            path.startsWith("/api/activitypub/"))
        return readDisplay(path, displayGeneration)
    }

    private val publicProfileWrite = Mutex()
    private var publicProfileRevision = 0L

    /** 保存前に始めた GET は新しい訪問にも古い訪問にも採用しない。 */
    suspend fun readPublicProfile(
        refresh: Boolean, restore: Boolean,
        denied: () -> Unit, publish: (EditableProfile, DisplayOrigin) -> Unit,
    ) {
        var canRestore = restore && !publicProfileWrite.isLocked
        while (true) {
            val revision = publicProfileWrite.withLock { publicProfileRevision }
            readProjection(EditableProfileResource, revision, refresh, canRestore,
                current = { revision == publicProfileRevision }, denied = denied, publish = publish)
            if (publicProfileWrite.withLock { revision == publicProfileRevision }) return
            canRestore = false
        }
    }

    suspend fun savePublicProfile(name: String, summary: String): EditableProfile {
        var reusable = true
        val (revision, profile) = publicProfileWrite.withLock {
            publicProfileRevision++
            val saved = api.request(EditableProfileResource.path(Unit), "PUT",
                obj("display_name" to name, "summary" to summary), onNoStore = { reusable = false })
            publicProfileRevision to prepareDisplay { EditableProfileResource.codec.decode(saved) }
        }
        storeProjection(EditableProfileResource, profile.takeIf { reusable }) { revision == publicProfileRevision }
        return profile
    }

    /** 名簿（users Shape）から読むステータス。アカウントで 1 つのタイマーが期限と復帰時に読み直す。 */
    private val userStatusClock by lazy {
        val users = repo.users
        UserStatusClock(users.displayRows, config.userId, snapshotFlow { env.visible }, scope, users.connectionRows) {
            // 所属 0 件などで名簿に本人がいないときだけ使う。編集に要る版（profile_rev）も返る。在席の処理が起動時に読む
            // 本人のプロフィールと同じ 1 本の読み込みを使い、別に GET しない。
            presence.ownProfile(reload = reloadOwnProfile.also { reloadOwnProfile = false }).ownUserStatus()
        }
    }
    private var reloadOwnProfile = false

    /**
     * 相手のプロフィール（ステータスとタイムゾーン）。メンバーの詳細を開いたときに 1 回だけ読む。名簿（users Shape）に
     * いる相手はステータスに名簿の値を使い、名簿にないタイムゾーンだけを使う。名簿にいない相手（ゲストから見た、
     * 共通のチャンネルを離れた相手など）は両方を使う。応答は `private, no-store` なので、メモリにだけ持ち端末に残さない。
     */
    suspend fun readMemberProfile(userId: String): MemberProfile =
        (api.request("/api/users/${userId.encodeURLParameter()}/profile") as JsonObject).memberProfile()

    /** 本人の値の読み込み（名簿に本人がいないとき）に失敗していれば、読み直す。 */
    fun retryOwnUserStatus() {
        if (userStatusClock.own.value.loadFailed) reloadOwnProfile = true
        userStatusClock.retry()
    }
    val userStatuses: StateFlow<UserStatuses> get() = userStatusClock.statuses

    /**
     * 本人のステータスの編集の可否と初期値。今の接続で受け取った行か保存の応答から、版（profile_rev）が分かるまでは
     * 開かない。受け取った名簿に本人がいなければ GET /api/users/me/profile で読む。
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
     * [baseRev] は編集を開いたときの版。保存されているプロフィールがこの版より新しければ（別の端末か、応答を待てなかった
     * 自分の保存かは区別できない）、サーバーは書き込まずに 409 を返すので、現在値を本人の値として受け取り、[UserStatusConflict] を投げる。[USER_STATUS_SAVE_TIMEOUT_MS] で応答がなければ失敗とする
     * （届いたかは分からないので、次の保存も最後に分かった版を送り、届いていれば 409 になる）。
     */
    suspend fun saveUserStatus(status: UserStatus, baseRev: Long?): OwnUserStatus = userStatusClock.saving {
        ownProfileWrite.withLock {
            val users = repo.users
            val before = (users.connectionRows.value ?: users.displayRows.value)
                .firstOrNull { it.text("id") == config.userId }?.userStatus()
            val body = JsonObject(status.payload() + listOfNotNull(baseRev?.let { "base_rev" to JsonPrimitive(it) }))
            // 応答（待つのをやめるまで）を、在席の処理がほかの保存との重なりとして数える。
            // 保存の間に受理した heartbeat の在席を、応答の在席で戻さない。
            val beats = presence.saveMark()
            val zones = presence.saveStarted()
            try {
                val response = try {
                    // トークンの更新が遅くても、認証の準備から応答を読み終えるまでを15秒だけ待つ（保存は最後まで送る）。
                    awaitWithin(scope, USER_STATUS_SAVE_TIMEOUT_MS, cancelLate = false) {
                        api.request("/api/users/me/profile", "PATCH", body)
                    } as? JsonObject ?: error("Profile save timed out")
                } catch (failure: ApiException) {
                    val current = failure.profileConflict() ?: throw failure
                    userStatusClock.saved(current, before)
                    failure.conflictProfile()?.let { presence.adoptProfile(it, sentZone = zones, since = beats) }
                    // 応答より先に、より新しい版の行（別の端末の保存）や保存の応答を受け取っていれば、そちらを今の値として示す。
                    val row = (users.connectionRows.value ?: users.displayRows.value)
                        .firstOrNull { it.text("id") == config.userId }?.ownUserStatus()
                    throw UserStatusConflict(userStatusClock.newestKnown(current, row))
                }
                // 手動の離席・通知の一時停止とその版も、同じ応答から受け取る。
                presence.adoptProfile(response, sentZone = zones, since = beats)
                response.ownUserStatus().also { userStatusClock.saved(it, before) }
            } finally {
                presence.saveFinished()
            }
        }
    }

    /**
     * 在席（docs/user-status.md）。アカウントで 1 つの処理が本人の heartbeat と、表示中の相手の一括照会を受け持つ。
     * Session の終了（ログアウト・アカウントの切り替え）で scope とともに止まる。
     */
    private val presenceState = lazy {
        PresenceHub(config.userId, scope, { path, method, body -> api.request(path, method, body) },
            { kotlin.time.Clock.System.now().toEpochMilliseconds() }, ownProfileWrite, ::guestChannelLookup,
            knownRev = { userStatusClock.own.value.current?.rev },
            onProfile = ::adoptPresenceSave,
            onRead = { profile -> userStatusClock.read(profile.ownUserStatus()) },
            heartbeatSend = { body, beforeSend ->
                api.request("/api/presence/heartbeat", "POST", body, beforeSend = beforeSend,
                    timeoutMillis = PRESENCE_HEARTBEAT_TIMEOUT_MS)
            })
    }
    val presence: PresenceHub by presenceState

    private val timeZoneState = lazy {
        val platform = repo.platform
        DeviceZoneSync(presence.zone, presence::saveZone, platform::deviceTimeZone,
            object : DetectedZoneStore {
                override fun read() = platform.readDetectedTimeZone()
                override fun write(zone: String) = platform.writeDetectedTimeZone(zone)
            },
            scope, foreground = { env.visible }, online = { env.online },
            // 初めて自動で設定したら、全員に公開され、地域を推測できることを伝える（Web・TUI と同じ文）。
            // 長い文なので Web と同じく 15 秒示す。
            onFirst = { zone -> showToast(t("userStatus.zoneApplied", "zone" to zone), durationMillis = 15_000L) },
            manualTurns = { presence.manualZoneTurns }, settling = presence.zoneSettling, readAgain = presence::retryOwn,
            zoneTakes = { presence.zoneTakes })
    }

    /**
     * 端末のタイムゾーンの自動設定（docs/user-status.md）。起動・前面への復帰・端末のタイムゾーンの変更で確かめ、
     * 自動のあいだに端末の値が前回の検出から変わったときだけ送る。Session の終了で止まる。
     */
    val timeZones: DeviceZoneSync by timeZoneState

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
     * ゲストは相手と共有するチャンネルを照会に添える（サーバーが双方の所属を確かめる）。照会と答えの反映のたびに 1 回、
     * 今の所属と閲覧可否から相手ごとの共有チャンネルをまとめ、候補（表示箇所のチャンネル）のうち今も共有しているものを
     * 優先して選ぶ。ゲスト以外は添えない。
     */
    private fun guestChannelLookup(): (String, List<String>) -> String? {
        val me = config.userId
        if (repo.users.displayRows.value.firstOrNull { it.text("id") == me }?.flag("is_guest") != true) return { _, _ -> null }
        return sharedChannels(me, repo.members.rows.value, repo.channels.rows.value, repo.channelsWithoutAccess.value)
    }

    val channelPins by lazy { ChannelPins(this) }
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

    fun cacheHomeDetail(key: String, rows: List<Row>, prepared: HomeTimelineCache.Prepared? = null) {
        homeTimelines.save("detail:$key", HomeTimelineSnapshot(rows, false, 0, 0, 0), prepared)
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

    private var federation by mutableStateOf<FederationStatus?>(null)
    var activityPubAvailable by mutableStateOf<Boolean?>(null)
        private set
    val federationDisplayEnabled get() = federation?.enabled
    val activityPubActor get() = federation?.actor

    private suspend fun loadActivityPubAvailability() {
        if (activityPubAvailable != null) return
        try {
            readProjection(FederationStatusResource, 0, env.online, restore = federation == null,
                current = { env.homeVisible }, denied = { federation = null },
            ) { status, origin ->
                federation = status
                if (origin == DisplayOrigin.Current) activityPubAvailable = status.enabled
            }
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            // 連合の状態が不明なときは、投稿の送信に控えを使わない。
        }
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
    private var profileConnection = -1
    private var restoredProfiles = false
    private val accountProfilesMutex = Mutex()

    suspend fun loadAccountProfiles(force: Boolean = false, refresh: Boolean = env.online) = accountProfilesMutex.withLock {
        val now = kotlin.time.Clock.System.now().toEpochMilliseconds()
        if (!force && profileConnection == networkRevision && now - accountProfilesChecked in 0 until 60_000L) return@withLock
        val connection = networkRevision
        try {
            readProjection(MentionResource, 0, refresh && env.online, restore = !restoredProfiles,
                current = { connection == networkRevision },
                denied = { accountDirectory = AccountDirectory(emptyList()) },
            ) { directory, _ ->
                accountDirectory = directory
            }
            restoredProfiles = true
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            // 一時的な障害で表示中の名前やアバターを外さない。
        }
        if (refresh && env.online && connection == networkRevision) {
            accountProfilesChecked = now
            profileConnection = connection
        }
    }

    val instanceColors by lazy { InstanceColors(this) }
    private val emojiCatalog = WorkspaceEmojiCatalog(this)
    val workspaceEmojis get() = emojiCatalog.rows
    val workspaceEmojiIndex get() = emojiCatalog.images
    val workspaceEmojiRestored get() = emojiCatalog.hydrated
    val workspaceEmojiLoading get() = emojiCatalog.loading
    val workspaceEmojiError get() = emojiCatalog.error
    fun workspaceEmojiCatalogIsFresh() = emojiCatalog.fresh(kotlin.time.Clock.System.now().toEpochMilliseconds())
    internal fun workspaceEmojiCatalogIsFresh(now: Long) = emojiCatalog.fresh(now)
    fun noteUnknownEmojis(names: Collection<String>) = emojiCatalog.noteUnknownEmojis(names)
    suspend fun loadWorkspaceEmojis(force: Boolean = false, sync: Boolean = false, refresh: Boolean = env.online) =
        emojiCatalog.load(force, sync, refresh)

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
    private val positions = ChannelReadPositions(this, initialReadPositions)
    val channelReadPositions get() = positions.rows
    val channelReadPositionsAvailable get() = positions.available
    val channelReadPositionsChecked get() = positions.checked
    val hasVerifiedReadPositions get() = positions.verified
    private val sidebarChanges = MutableStateFlow(0L)
    val threadDetails = ThreadDetails(this)
    val joinedThreads = JoinedThreads(
        initial = initialJoinedThreads,
        save = { threads, isCurrent ->
            val raw = prepareDisplay { encodeJoinedThreads(threads) }
            platform.writeDisplayProjection(joinedThreadsCacheKey, raw, isCurrent)
        },
        delete = platform::forgetJoinedThread,
        excluded = repo::sidebarChannelExcluded,
        restore = {
            platform.readCache(joinedThreadsCacheKey)?.let { raw -> prepareDisplay { decodeJoinedThreads(raw) } }
        },
        revoke = { platform.removeCache(joinedThreadsCacheKey) },
        connection = { networkRevision },
        dispatcher = platform.dataDispatcher,
        request = { readDisplay(it, sidebarChanges.value) },
    )

    init {
        repo.onSidebarChannelsChanged = { ids ->
            sidebarChanges.value++
            positions.remove(ids)
            if (ids.isNotEmpty()) {
                threadDetails.removeChannels(ids)
                joinedThreads.removeChannels(ids)
            }
        }
    }
    private val sidebarDisplay = lazy { SidebarDisplay(scope, repo.directorySources, channelPins, positions, joinedThreads) }
    fun sidebar(topics: Flow<DisplaySources<TopicRegistry>>) = sidebarDisplay.value.pages(topics)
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
            Triple(positions.updates, navigationCacheRevision, PrefetchPlan(targets, members, active, inMemory))
        }.map { it.third }
        runPrefetches(plans, needsPrefetch = { repo.canPrefetchChannel(it.channelId, it.unreadSince) }) { id, unreadSince, keepInMemory ->
            repo.prefetchChannel(id, unreadSince, keepInMemory, activeChannel)
        }
    }

    suspend fun markChannelRead(
        channelId: String,
        messageId: String,
        timestamp: Long,
        onReadStart: (ChannelReadPosition) -> Unit = {},
        viewingChannel: () -> Boolean = { this.channelId == channelId && thread == null },
    ) = positions.mark(channelId, messageId, timestamp, onReadStart, viewingChannel)

    private val roleLock = Mutex()
    private var roleVersion = 0
    class Roles(val admins: Set<String>, val protected: Set<String>)
    private val roleHistory = DisplayHistory<Roles>(null)
    val roleSources by derivedStateOf { roleHistory.sources(networkRevision) }
    val admins get() = roleHistory.value?.admins ?: if (roleSources.denied) emptySet() else null
    val protectedAdmins get() = roleHistory.value?.protected.orEmpty()
    val canAdminister get() = admins?.contains(config.userId) ?: config.isAdmin

    /** 起動と設定画面の同時取得をまとめ、変更中の古い一覧で権限を上書きしない。 */
    suspend fun refreshAdmins(): Boolean {
        val version = roleVersion
        return roleLock.withLock {
            if (version != roleVersion) return@withLock true
            try {
                val connection = networkRevision
                var loaded = false
                DisplayRead {
                    val result = readDisplay("/api/users/admins", version.toLong()).jsonObject
                    prepareDisplay {
                        fun ids(name: String) = result.getValue(name).jsonArray.mapTo(mutableSetOf()) {
                            require(it.jsonPrimitive.isString && it.jsonPrimitive.content.isNotBlank())
                            it.jsonPrimitive.content
                        }
                        Roles(ids("user_ids"), ids("protected_user_ids"))
                    }
                }.collect({ connection == networkRevision && roleVersion == version }, onDenied = {
                    // 空集合で明示的に失効させる。未着を示す null は起動時の権限へ戻ってしまう。
                    roleHistory.clear()
                    roleVersion++
                }) { roles, _ ->
                    roleHistory.confirm(roles, connection)
                    roleVersion++
                    loaded = true
                }
                loaded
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
        val connection = networkRevision
        api.request("/api/users/${id.encodeURLParameter()}/admin", "PATCH", obj("is_admin" to grant))
        check(connection == networkRevision)
        roleHistory.confirm(Roles(if (grant) current + id else current - id, protectedAdmins), connection)
        roleVersion++
    }

    var searchEngine by mutableStateOf("google")
    private val keywordPreferences = lazy {
        NotificationKeywordPreferences(scope, repo.platform::notificationKeywords) { networkRevision }
    }
    val notificationKeywords get() = keywordPreferences.value

    private val preferenceState = lazy { SearchPreferencesController(this, scope) }
    val searchPreferences
        get() = preferenceState.value

    var surfaces by mutableStateOf<List<Row>>(emptyList())
    var capabilities by mutableStateOf<JsonObject>(JsonObject(emptyMap()))
    var target by mutableStateOf<String?>(null)
    private val assetClient = HttpClient()
    val assets = mutableMapOf<String, JsonElement>()
    private val federatedNotices = lazy { ActivityPubNotificationsState(this, activityPubDisplayDispatcher) }
    val activityPubNotifications by federatedNotices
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
    var networkRevision by mutableIntStateOf(0)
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
        if (old.online && !next.online) {
            networkRevision++
            positions.reconnect()
        }
        if (reconnect && old.online && old.visible && next.online && next.visible) sidebarReconnectRevision++
        if (next.online && (reconnect || !old.online || (!old.visible && next.visible))) {
            if (inboxState.isInitialized()) notificationInbox.reset()
            if (reconnect || !old.online) positions.reconnect()
            networkRevision++
            repo.refresh(reconnect = true, activeChannelId = platform.activeChannelId(next))
            if (federatedNotices.isInitialized()) activityPubNotifications.reconnect()
            if (preferenceState.isInitialized()) searchPreferences.reconnect()
        }
    }

    private val translationClient = lazy {
        TranslationClient(api, scope, ::translationAllowed, repo::observeEncryption,
            report = { toast = t(it) }, connection = { networkRevision }, access = { repo.conversationDirectory.value.access })
    }
    val translations by translationClient

    private fun translationAllowed(id: String): Boolean {
        if (!platform.messageTranslationEnabled || !env.visible || !env.online ||
            currentEncryptionRecords != EncryptionRecords.Loaded || id in repo.channelsWithoutAccess.value ||
            id in repo.linkedMessages.channelsWithCiphertext.value) return false
        val channel = repo.channels.connectionRows.value?.firstOrNull { it.text("id") == id } ?: return false
        if (channel.flag("is_private") && repo.members.connectionRows.value?.none {
                it.text("channel_id") == id && it.text("user_id") == config.userId && !it.present("deleted_at")
            } != false) return false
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
            snapshotFlow { Triple(networkRevision, env.visible, env.homeVisible) }.first { (_, visible, homeVisible) ->
                if (homeVisible && (initialCheck || visible)) {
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
        scope.launch { positions.restore() }
        scope.launch { joinedThreads.restoreSaved() }
        scope.launch {
            var readAttemptConnection = networkRevision
            pollWhileVisible(
                snapshotFlow { env.online && env.visible },
                changes = merge(
                    snapshotFlow { sidebarReconnectRevision }.drop(1).map { Unit },
                    sidebarChanges.drop(1).map { Unit },
                ),
                interval = 10_000,
                onTimeout = {
                    positions.finishAttempt(readAttemptConnection)
                },
            ) {
                val connection = networkRevision
                readAttemptConnection = connection
                try {
                    positions.refresh(connection)
                } catch (e: CancellationException) {
                    throw e
                } catch (_: Exception) {
                    // Keep the last successful read positions while the network is unavailable.
                }
                positions.finishAttempt(connection)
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
        timeZones.start()
        // 前面に戻したら、端末のタイムゾーンを読み直す（端末の中だけで確かめ、変わったときだけ送る）。
        // オンラインに戻ったときも同じ（オフラインの間は送らない）。
        scope.launch {
            snapshotFlow { env.visible to env.online }.drop(1).collect { (visible, online) ->
                if (visible && online) timeZones.check()
            }
        }
        // 名簿の本人の版が進んだら（ほかの端末の変更）、名簿にない手動の離席と通知の一時停止を読み直す。
        scope.launch {
            repo.users.connectionRows.map { rows -> rows?.firstOrNull { it.text("id") == config.userId }?.profileRev() }
                .distinctUntilChanged().collect { presence.noticeRev(it) }
        }
        // 名簿が再接続で取り直した後に追いついたら、切断の後の本人の設定をその版で確かめる（通知の同期が先に終わっても、
        // 確かめるまで新着の判断を保留する）。
        scope.launch {
            var synced = false
            repo.users.connectionRows.collect { rows ->
                if (rows == null) synced = false
                else if (!synced) {
                    synced = true
                    presence.rosterSynced(rows.firstOrNull { it.text("id") == config.userId }?.profileRev())
                }
            }
        }
        // 名簿に本人の行がない間は、メニューを開いたとき・オンラインに戻ったときに本人の設定を読み直す。
        presence.followOwnListing(scope, repo.users.connectionRows)
        scope.launch {
            snapshotFlow { Triple(env.online, env.visible, env.interactive) }
                .collect { (online, visible, interactive) -> presence.update(online, visible, interactive) }
        }
        scope.launch {
            pollWhileVisible(snapshotFlow { env.online && env.visible }, surfaceChanges, 2000, 30000) {
                val connection = networkRevision
                DisplayRead {
                    val result = readDisplay("/api/app-surfaces")
                    prepareDisplay { result.confirmedRows() }
                }.collect({ networkRevision == connection && env.online && env.visible },
                    onDenied = { surfaces = emptyList() }) { rows, _ -> surfaces = rows }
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
                val users = repo.users.displayRows.value.map { it.text("id") to it.text("user_name") }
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
        attachmentLinks.close()
        if (forwards.isInitialized()) forwardedMessages.close()
        if (sidebarDisplay.isInitialized()) sidebarDisplay.value.close()
        if (translationClient.isInitialized()) translations.close()
        if (homeLiveState.isInitialized()) homeLiveState.value.close()
        notificationReads.close()
        if (federatedNotices.isInitialized()) activityPubNotifications.close()
        toastController.close()
        if (preferenceState.isInitialized()) preferenceState.value.close()
        if (keywordPreferences.isInitialized()) keywordPreferences.value.close()
        homeTimelines.clear()
        if (inboxState.isInitialized()) notificationInbox.close()
        accountDetails.clear()
        if (restoredBitmaps == null) bitmapCache.close()
        imageCache.close()
        assetClient.close()
        if (timeZoneState.isInitialized()) timeZones.stop()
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
