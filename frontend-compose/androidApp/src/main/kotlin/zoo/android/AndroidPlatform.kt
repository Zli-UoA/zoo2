package zoo.android

import zoo.android.ui.NavigationTabs
import zoo.android.ui.TimelineItem
import zoo.android.ui.TopPage
import android.content.ActivityNotFoundException
import android.content.pm.PackageManager
import android.content.Context
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Intent
import android.net.Uri
import android.provider.OpenableColumns
import androidx.compose.runtime.*
import androidx.compose.ui.graphics.asImageBitmap
import io.ktor.client.*
import io.ktor.client.request.*
import io.ktor.client.statement.*
import io.ktor.http.*
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.UUID
import kotlinx.coroutines.*
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.*
import zoo.*

internal fun android.app.Activity.openExternalBrowser(url: Uri): Boolean {
    // Resolve a generic browser first. An implicit intent for this specific
    // URL would hit Zoo's own App Link again.
    val probe = Intent(Intent.ACTION_VIEW, Uri.parse("https://example.invalid/"))
        .addCategory(Intent.CATEGORY_BROWSABLE)
    val browsers = packageManager.queryIntentActivities(probe, PackageManager.MATCH_DEFAULT_ONLY)
        .map { it.activityInfo.packageName }.distinct().filterNot { it == packageName }
    val preferred = probe.resolveActivity(packageManager)?.packageName?.takeIf { it in browsers }
    val ordered = if (preferred == null) browsers else listOf(preferred) + (browsers - preferred)
    return ordered.any { browser ->
        try {
            startActivity(Intent(Intent.ACTION_VIEW, url).addCategory(Intent.CATEGORY_BROWSABLE).setPackage(browser))
            true
        } catch (_: ActivityNotFoundException) {
            false
        }
    }
}

internal val navigationCacheLimits = listOf(0, 4, 8, 16)
internal val attachmentCacheSizesMiB = listOf(0, 128, 256, 512, 1024, 2048)
private const val DefaultAttachmentCacheMiB = 512
internal const val BytesPerMiB = 1024L * 1024

internal fun androidFormatTimestamp(timestamp: String, pattern: String, locale: String): String =
    try {
        val instant = Instant.ofEpochMilli(timestampMillis(timestamp) ?: throw IllegalArgumentException())
        androidDateTimeFormatter(pattern, locale).format(instant)
    } catch (_: Exception) {
        timestamp
    }

internal fun androidTimestampFormatter(
    pattern: String, locale: String, parse: (String) -> Long? = ::timestampMillis,
    zone: ZoneId = ZoneId.systemDefault(),
): (String) -> String {
    val formatter = androidDateTimeFormatter(pattern, locale, zone)
    return { timestamp ->
        parse(timestamp)?.let { formatter.format(Instant.ofEpochMilli(it)) } ?: timestamp
    }
}

private fun androidDateTimeFormatter(pattern: String, locale: String, zone: ZoneId = ZoneId.systemDefault()) =
    DateTimeFormatter.ofPattern(pattern, java.util.Locale.forLanguageTag(locale)).withZone(zone)

internal fun accountCacheDirectory(context: android.content.Context, base: String, user: String) =
    context.cacheDir.resolve("accounts/${AttachmentImageDiskCache.digest("$base:$user")}")

/** アカウント単位の、端末だけに置く入力の状態（会話の下書き、最近使った絵文字）の保存先。 */
internal fun accountInputPreferences(context: android.content.Context, cacheDirectory: java.io.File) =
    context.getSharedPreferences("account-input-${cacheDirectory.name}", 0)

/** ログイン前（セッションの復元中）に、そのアカウントで保存した会話の下書きを読む。 */
internal fun readSavedDraft(context: android.content.Context, account: ShareAccount, key: String): String =
    accountInputPreferences(context, accountCacheDirectory(context, account.server, account.userId))
        .getString("draft:$key", "").orEmpty()

internal fun android.content.SharedPreferences.Editor.replaceDraft(key: String, text: String) {
    if (text.isEmpty()) remove("draft:$key") else putString("draft:$key", text)
    remove(RecoveredSendPrefix + key)
    apply()
}

/** 同じアカウントの、入力欄に戻した送信の記録（ログイン前の起動画面から読む）。 */
internal fun readSavedRecoveredSend(context: android.content.Context, account: ShareAccount, key: String): RecoveredSend? =
    accountInputPreferences(context, accountCacheDirectory(context, account.server, account.userId))
        .getString(RecoveredSendPrefix + key, null)
        ?.let { runCatching { kotlinx.serialization.json.Json.parseToJsonElement(it) as? JsonObject }.getOrNull() }
        ?.let(RecoveredSend::from)

internal fun accountImageDirectory(context: android.content.Context, base: String, user: String) =
    context.noBackupFilesDir.resolve("image-cache/${AttachmentImageDiskCache.digest("$base:$user")}/images")

internal data class SavedHomeDisplay(
    val timeline: String,
    val home: SavedHome?,
    val instanceColors: Map<String, Int>,
) {
    // このウィンドウで実際に描いた投稿だけを、接続後の最初の変換まで引き継ぐ。
    var displayed: List<TimelineItem>? = null
}

internal fun readSavedHomeDisplay(context: android.content.Context, account: ShareAccount): SavedHomeDisplay {
    val (base, userId) = account
    val prefs = context.getSharedPreferences("preferences", android.content.Context.MODE_PRIVATE)
    val preference = homePreferenceKey(base, userId, homeTimelinePreferencePrefix)
    val timeline = savedHomeTimeline(prefs.getString("$base:$userId:$preference", "").orEmpty())
    val home = runCatching {
        val cache = DisplayCache(context, account)
        readSavedHome(timeline, cache.read(homeTimelineCacheKey(timeline)) ?: cache.read(legacyStartupHomeCacheKey))
    }.getOrNull()
    val colors = runCatching { readInstanceColors(context, account) }.getOrDefault(emptyMap())
    return SavedHomeDisplay(timeline, home, colors)
}

internal const val instanceColorsCacheKey = "activitypub-instance-colors"

/** 旧 Android の「ホームを表示」。非表示タブへの初回移行で読み取り、消去する。 */
private const val LEGACY_HOME_VISIBLE_PREFERENCE = "zoo.home.visible"

@Synchronized
internal fun android.content.SharedPreferences.navigationTabs(): NavigationTabs {
    val values = all
    val hidden = (values["navigation-hidden"] as? Set<*>)?.filterIsInstance<String>()?.toSet().orEmpty()
    val tabs = NavigationTabs.restore(
        values["navigation-order"] as? String,
        hidden,
        values["navigation-start"] as? String,
    )
    if (LEGACY_HOME_VISIBLE_PREFERENCE !in values) return tabs
    val editor = edit().remove(LEGACY_HOME_VISIBLE_PREFERENCE)
    if (values[LEGACY_HOME_VISIBLE_PREFERENCE] != false) {
        editor.apply()
        return tabs
    }
    val migrated = tabs.copy(hidden = tabs.hidden + TopPage.Home)
    val start = migrated.initial()
    // 旧設定の消去とタブの移行を同じ編集にまとめる。
    editor.putStringSet("navigation-hidden", hidden + TopPage.Home.name)
    if (start != migrated.start) editor.putString("navigation-start", start.name)
    editor.apply()
    return migrated.copy(start = start)
}

private fun readInstanceColors(context: android.content.Context, account: ShareAccount): Map<String, Int> {
    val cache = DisplayCache(context, account)
    val saved = cache.read(instanceColorsCacheKey) ?: return emptyMap()
    return Json.parseToJsonElement(saved).jsonObject.mapNotNull { (host, value) ->
        (value as? JsonPrimitive)?.intOrNull?.takeIf { it in 0..0xffffff }?.let { host to it }
    }.toMap()
}

private fun linkPreviewCache(context: android.content.Context, accountDirectory: java.io.File) =
    AccountCache(context.noBackupFilesDir.resolve("link-previews/${accountDirectory.name}"), maxEntries = 1024)

internal fun readSavedLinkPreview(context: android.content.Context, account: ShareAccount, url: String): PreviewData? {
    val key = publicUrl(url)?.toString() ?: return null
    val cache = linkPreviewCache(context, accountCacheDirectory(context, account.server, account.userId))
    return runCatching { cache.read(key)?.let { parseSavedPreview(it, key, EmbedPolicy(account.server)) } }.getOrNull()
}

internal fun androidTheme(prefs: android.content.SharedPreferences): String =
    prefs.getString("theme", "system") ?: "system"

/** 表示言語。アプリで選んだ言語、未選択なら端末の言語（[resolveAppLocale]）。 */
internal fun androidLanguage(prefs: android.content.SharedPreferences, deviceLanguages: List<String>): String =
    resolveAppLocale(prefs.getString("locale", null), deviceLanguages)

internal fun androidDark(theme: String, systemDark: Boolean): Boolean =
    theme == "dark" || theme == "system" && systemDark

private fun imageCachePreference(account: String) = "attachment-cache-mib:$account"

internal fun readImageCacheSize(context: android.content.Context, account: String): Int =
    context.getSharedPreferences("preferences", android.content.Context.MODE_PRIVATE)
        .getInt(imageCachePreference(account), DefaultAttachmentCacheMiB)
        .takeIf { it in attachmentCacheSizesMiB } ?: DefaultAttachmentCacheMiB

internal class AndroidPlatform(
    private val context: Context,
    private val http: HttpClient,
    private val auth: DeviceAuth,
    private val base: String,
    private val userId: String,
    val logout: () -> Unit,
    private val screens: SessionScreens<ActivityActions>,
    val folders: AccountFolders = AccountFolders(context, ShareAccount(base, userId)),
    val startupPins: ChannelPinState? = null,
    override val dataDispatcher: kotlinx.coroutines.CoroutineDispatcher? = null,
) : Platform {
    override val messageDispatcher = Dispatchers.Default.limitedParallelism(1)

    /** E2EE の端末（#359）。ログインしたあとに設定する。 */
    override var messageEncryption: zoo.MessageEncryption? = null
    private val screen get() = screens.current ?: throw CancellationException("Screen closed")
    private val recentPhotos = RecentPhotos(context)

    /** ログインに使う OIDC の issuer（失効の画面の AuthZ へのリンクに使う）。 */
    var issuer: String? = null
    var e2ee: zoo.crypto.E2eeDeviceManager? = null

    private val prefs = context.getSharedPreferences("preferences", 0)
    private fun accountPreferenceKey(key: String) = "$base:$userId:$key"

    private val translationKey = accountPreferenceKey("zoo:labs:v1:messageTranslation")
    override var messageTranslationEnabled by mutableStateOf(prefs.all[translationKey] == true)
        private set

    fun enableMessageTranslation(enabled: Boolean) {
        messageTranslationEnabled = enabled
        prefs.edit().putBoolean(translationKey, enabled).apply()
    }

    var tabs by mutableStateOf(prefs.navigationTabs())
        private set

    fun saveTabs(value: NavigationTabs) {
        tabs = value
        prefs.edit()
            .putString("navigation-order", value.order.joinToString(",") { it.name })
            .putStringSet("navigation-hidden", value.hidden.map { it.name }.toSet())
            .putString("navigation-start", value.start.name)
            .apply()
    }

    var navigationCacheLimit by mutableIntStateOf(prefs.getInt("navigation-cache-limit", 8).takeIf {
        it in navigationCacheLimits
    } ?: 8)
        private set

    fun saveNavigationCacheLimit(limit: Int) {
        if (limit !in navigationCacheLimits) return
        navigationCacheLimit = limit
        prefs.edit().putInt("navigation-cache-limit", limit).apply()
    }
    private val savedTheme = androidTheme(prefs)

    /** アプリで選んだ言語。null なら端末の言語に従う（設定の言語一覧で「端末の言語に従う」を選択中にする）。 */
    var savedLocale by mutableStateOf(prefs.getString("locale", null)?.takeIf { it in appLocales })
        private set

    /** 端末の言語から決めた表示言語（アプリで言語を選んでいないときの言語）。 */
    fun deviceLocale(): String = resolveAppLocale(null, deviceLanguageTags(context))
    private fun reducedMotion() = android.provider.Settings.Global.getFloat(
        context.contentResolver, android.provider.Settings.Global.ANIMATOR_DURATION_SCALE, 1f,
    ) == 0f

    var env by mutableStateOf(Environment(path = "/home", touch = true, oidc = true,
        theme = savedTheme,
        locale = androidLanguage(prefs, deviceLanguageTags(context)),
        dark = androidDark(savedTheme, (context.resources.configuration.uiMode and 48) == 32),
        reducedMotion = reducedMotion(),
        swipeReply = prefs.getBoolean("swipe-reply", true),
        operationHaptics = prefs.getBoolean("operation-haptics", true),
    ))
        private set

    private val files = java.util.concurrent.ConcurrentHashMap<String, Uri>()
    private val cacheDirectory = accountCacheDirectory(context, base, userId)
    private val cache = DisplayCache(context, ShareAccount(base, userId))
    private val displayReadScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val conversationReads = SharedReadRequests<ConversationReadKey, SavedConversation?>(displayReadScope)
    private val displayReadRevisions = java.util.concurrent.ConcurrentHashMap<String, Long>()
    private val conversationWindowReaders = mutableMapOf<Pair<String, ConversationSlot>, Int>()
    private val conversationWindowLock = Mutex()
    // 別の訪問が書き込んだ後に、新しい読み手が以前の読み出しを共有しないようにする。
    private val completedWrites = java.util.concurrent.atomic.AtomicLong()
    private data class ConversationReadKey(val channel: String, val slot: ConversationSlot, val revision: Long, val writes: Long)

    private inline fun <T> updateConversation(block: () -> T): T =
        try { block() } finally { completedWrites.incrementAndGet() }

    private val previewRoot = java.io.File(context.cacheDir, "preview-files")
    private val previewDirectory = java.io.File(previewRoot, cacheDirectory.name)
    private val previewLock = Mutex()
    private var previewsClosed = false
    private val linkPreviews = linkPreviewCache(context, cacheDirectory)
    private val encryptionHistory = AccountCache(java.io.File(context.noBackupFilesDir, "e2ee-channel-history/${cacheDirectory.name}"))
    private val mediaProxy = AndroidMediaProxy(context, base)
    private val attachmentCachePreference = imageCachePreference(cacheDirectory.name)
    private val imageDirectory = accountImageDirectory(context, base, userId)
    var attachmentCacheSizeMiB by mutableIntStateOf(readImageCacheSize(context, cacheDirectory.name))
        private set
    private val attachmentCacheSettingsLock = Mutex()
    private val images = AndroidImageCache(
        imageDirectory, maxBytes = attachmentCacheSizeMiB * BytesPerMiB,
        legacyDirectory = cacheDirectory.resolve("images"),
    )

    suspend fun enforceAttachmentCacheSize(): Boolean = attachmentCacheSettingsLock.withLock {
        images.resizeAttachmentCache(attachmentCacheSizeMiB * BytesPerMiB)
    }

    suspend fun saveAttachmentCacheSize(sizeMiB: Int): Boolean {
        if (sizeMiB !in attachmentCacheSizesMiB) return false
        return attachmentCacheSettingsLock.withLock {
            if (attachmentCacheSizeMiB == 0 && sizeMiB > 0 && !images.resizeAttachmentCache(0)) {
                return@withLock false
            }
            attachmentCacheSizeMiB = sizeMiB
            prefs.edit().putInt(attachmentCachePreference, sizeMiB).apply()
            images.resizeAttachmentCache(sizeMiB * BytesPerMiB)
        }
    }
    private val dictionaries = java.util.concurrent.ConcurrentHashMap<String, Row>()

    /** アカウント単位の、端末だけに置く入力の状態（会話の下書き、最近使った絵文字）。ログアウトで消す。 */
    private val accountInput = accountInputPreferences(context, cacheDirectory)

    /** 入力の保存値への書き込みの回数（1 回の編集でまとめて書くことをテストで確かめる）。 */
    internal var inputEdits = 0
        private set

    private fun editInput(): android.content.SharedPreferences.Editor {
        inputEdits++
        return accountInput.edit()
    }

    // Shared by all windows in this login. Editing back to identical text still creates a new draft.
    val sendingIds = kotlinx.coroutines.flow.MutableStateFlow(emptySet<String>())
    private val draftVersions = androidx.compose.runtime.mutableStateMapOf<String, Long>()
    fun draftVersion(key: String) = draftVersions[key] ?: 0L
    private fun draftChanged(key: String) { draftVersions[key] = draftVersion(key) + 1 }

    fun readDraft(key: String): String = accountInput.getString("draft:$key", "").orEmpty()

    /**
     * 下書きを書き換えると、その入力欄に戻した送信の記録（[movePendingSendToDraft]）も同じ書き込みで消す
     * （本文を変えたら元の ID は使わない。編集して元の文面に戻しても、再起動後に古い ID を使わない）。
     * 戻した送信を残すときは、このあとに [writeRecoveredSend] で書き直す。
     */
    fun writeDraft(key: String, text: String) {
        draftChanged(key)
        editInput().replaceDraft(key, text)
    }

    /** チャンネル本体と、その配下の全スレッドの下書き（キーは `channel` または `channel:thread`）。保存値を 1 回だけ走査する。 */
    fun readChannelDrafts(channelIds: Set<String>): Map<String, String> {
        if (channelIds.isEmpty()) return emptyMap()
        return accountInput.all.mapNotNull { (key, value) ->
            val draftKey = key.takeIf { it.startsWith("draft:") }?.removePrefix("draft:")
            if (draftKey != null && draftKey.substringBefore(':') in channelIds && value is String && value.isNotEmpty()) draftKey to value else null
        }.toMap()
    }

    /** チャンネル本体と、その配下の全スレッドの下書きと送信待ちの本文を消す（暗号化に切り替わったチャンネル・DM）。保存値を 1 回だけ走査する。 */
    /** 消したものがあったかを返す（あれば、呼び出し元が端末へ書き終えたかを確かめる）。 */
    fun clearChannelDrafts(channelIds: Set<String>): Boolean {
        if (channelIds.isEmpty()) return false
        val keys = accountInput.all.filter { (key, value) ->
            val channel = when {
                key.startsWith("draft:") -> key.removePrefix("draft:").substringBefore(':')
                key.startsWith(RecoveredSendPrefix) -> key.removePrefix(RecoveredSendPrefix).substringBefore(':')
                key.startsWith(PendingSendPrefix) -> pendingSend(value)?.text("key")?.substringBefore(':')
                else -> null
            }
            channel in channelIds
        }.keys
        if (keys.isNotEmpty()) editInput().apply { keys.forEach(::remove) }.apply()
        return keys.isNotEmpty()
    }

    /**
     * 送信待ちの本文（平文チャンネルだけ）。入力欄はすぐ空にするが、サーバーが受け付けるまでは送信 ID ごとに残し、
     * 通信の失敗のあとにアプリを閉じても「下書きに戻す」で戻せるようにする。値は `key`・`text`・`created_at` の JSON。
     */
    fun writePendingSend(id: String, value: JsonObject) {
        editInput().putString(PendingSendPrefix + id, value.toString()).apply()
    }

    // 入力の保存値（下書き・戻した送信の記録・送信待ち）は、呼び出し元で `apply` する（メモリ上の値はすぐに、呼んだ順に変わり、
    // 端末への書き込みも SharedPreferences が同じ順に行う）。要求がその記録に頼るときは、要求の前に [flushInput] で、それまでの
    // 書き込みを端末へ書き終えたかを確かめる（UI のスレッドでは待たない）。
    /** [flushInput] を実行する所。1 本ずつ実行する IO のスレッド（テストでは呼び出し元で続けて実行する）。 */
    internal var inputWriteContext: kotlin.coroutines.CoroutineContext = Dispatchers.IO.limitedParallelism(1)

    /**
     * それまでに `apply` した入力の書き込みを、端末へ書き終えるまで待つ（空の `commit`。書き終えていなければ書き、失敗していれば
     * 書き直す）。テストで書き込みの失敗を再現するために差し替える。
     */
    internal var flushInputHook: () -> Boolean = { accountInput.edit().commit() }

    /**
     * それまでの入力の書き込みを端末へ書き終えたか（IO のスレッドで待つ）。書けなければ、それに頼る要求を始めない。
     * 結果は [inputUnflushed] にも残す（書けなかった削除・確認の書き込みを、次の同期で確かめ直す）。
     */
    suspend fun flushInput(): Boolean = withContext(inputWriteContext) { flushInputHook() }.also { unflushed.value = !it }

    private val unflushed = kotlinx.coroutines.flow.MutableStateFlow(false)

    /**
     * 最後の [flushInput] で、端末へ書けなかった（メモリ上の値が端末より新しい）。下書きの削除・暗号化と分かったチャンネルの
     * 消去・確認の書き込みなど、要求を伴わない書き込みも、書き終えるまで確かめ直す（画面の状態が間隔を空けて確かめ直す）。
     */
    val inputUnflushed: Boolean get() = unflushed.value
    val inputUnflushedState: kotlinx.coroutines.flow.StateFlow<Boolean> = unflushed

    /** [writePendingSend] のあと、端末へ書き終えるまで待つ。書けたかを返す。 */
    suspend fun writePendingSendDurably(id: String, value: JsonObject): Boolean {
        writePendingSend(id, value)
        return flushInput()
    }

    /**
     * 下書き（と戻した送信の記録）を、書き終えるまで待って消す。平文と確認する前のチャンネルでコマンドの要求を始める前に、
     * 端末に残っている元の下書きから再起動後に再実行させないために使う（本文は端末に書かない）。[pendingSends] は、
     * 「下書きに戻す」で入力欄に戻したが、確認前なので端末に残していた、このコマンドの復元元の送信待ち（同じ書き込みで消す）。
     * [draft] が false なら、下書きは消さない（端末の下書きは、先に送った別の送信のもの）。
     * 消す前の記録と、端末へ書き終えたかを返す（コマンドが実行前に断られたら [restoreClearedDraft] で書き戻す）。消す記録が無ければ
     * 書かずに成功とする。書けなかったときにメモリ上の値を戻すか（[putCleared]）は、待つ間に暗号化・DM と分かったかを見て
     * 呼び出し元が決める（消したチャンネルの平文を書き戻さない）。
     */
    suspend fun clearDraftDurably(
        key: String, pendingSends: Collection<String> = emptyList(), draft: Boolean = true,
    ): Pair<ClearedDraft, Boolean> {
        val cleared = ClearedDraft(key, accountInput.getString("draft:$key", null)?.takeIf { draft },
            accountInput.getString(RecoveredSendPrefix + key, null)?.takeIf { draft },
            pendingSends.mapNotNull { id -> accountInput.getString(PendingSendPrefix + id, null)?.let { id to it } }.toMap())
        if (cleared.draft == null && cleared.recovered == null && cleared.pendingSends.isEmpty()) return cleared to true
        editInput().apply {
            if (draft) remove("draft:$key").remove(RecoveredSendPrefix + key)
            pendingSends.forEach { remove(PendingSendPrefix + it) }
        }.apply()
        return cleared to flushInput()
    }

    /**
     * [clearDraftDurably] で消した記録を、メモリ上の値に戻す（端末へは、あとの書き込みと一緒に書く）。消したあとに新しく
     * 書かれた値（あとの下書き・送信待ち）は上書きしない。送信待ちは [pendingSends] に含むものだけを戻す（消したあとに
     * 確認の書き込みが移した・消したものは戻さない）。
     */
    fun putCleared(cleared: ClearedDraft, pendingSends: Set<String> = cleared.pendingSends.keys) {
        val draftKey = "draft:${cleared.key}"
        val recoveredKey = RecoveredSendPrefix + cleared.key
        editInput().apply {
            cleared.draft?.takeUnless { accountInput.contains(draftKey) }?.let { putString(draftKey, it) }
            cleared.recovered?.takeUnless { accountInput.contains(recoveredKey) }?.let { putString(recoveredKey, it) }
            cleared.pendingSends.forEach { (id, value) ->
                if (id in pendingSends && !accountInput.contains(PendingSendPrefix + id)) putString(PendingSendPrefix + id, value)
            }
        }.apply()
    }

    /**
     * [clearDraftDurably] で消した記録を、消す前のとおりに書き戻す（端末にあった本文だけを戻し、新しい本文は書かない）。
     * コマンドが無く通常の投稿へ切り替えるときは、この記録に頼って要求を始めるので、書き終えるまで待ち、書けたかを返す。
     */
    suspend fun restoreClearedDraft(cleared: ClearedDraft): Boolean {
        if (cleared.draft == null && cleared.recovered == null && cleared.pendingSends.isEmpty()) return true
        putCleared(cleared)
        return flushInput()
    }

    /**
     * 平文と確認する前に送った入力欄の本文が届いたら、その入力欄の端末の記録（確認前から残る下書きと戻した送信の記録）と、
     * 復元元の送信待ち（[pendingSends]）を 1 回で消す（届いた本文が再起動後に未送信として戻り、二重に送られないように）。
     * [draft] が false なら、下書きは消さない（端末の下書きは、先に送った別の送信のもの）。
     */
    fun clearSentDraft(key: String, pendingSends: Collection<String>, draft: Boolean) {
        if (!draft && pendingSends.isEmpty()) return
        editInput().apply {
            if (draft) remove("draft:$key").remove(RecoveredSendPrefix + key)
            pendingSends.forEach { remove(PendingSendPrefix + it) }
        }.apply()
    }

    fun removePendingSend(id: String) {
        editInput().remove(PendingSendPrefix + id).apply()
    }

    /**
     * 送信の開始。入力欄の下書きを消すのと送信待ちの本文を残すのを 1 回で書く（途中で終了しても、どちらかが残る）。
     * 要求はこの記録に頼るので、要求の前に [flushInput] で書き終えたかを確かめる。
     */
    fun moveDraftToPendingSend(draftKey: String, id: String, value: JsonObject, version: Long?) {
        editInput().apply {
            if (version == draftVersion(draftKey) && readDraft(draftKey) == value.text("text")) {
                draftChanged(draftKey)
                remove("draft:$draftKey").remove(RecoveredSendPrefix + draftKey)
            }
            putString(PendingSendPrefix + id, value.toString())
        }.apply()
    }

    /**
     * 「下書きに戻す」。送信待ちの本文を消すのと下書きに書くのを 1 回で書く（同じ本文が両方に残らない）。
     * [recovered] は、戻した送信の ID と内容（本文・添付・センシティブ指定）。再起動後も、変えずに送り直すときに元の ID を使う。
     */
    fun movePendingSendToDraft(id: String, draftKey: String, text: String, recovered: JsonObject? = null) {
        draftChanged(draftKey)
        editInput().remove(PendingSendPrefix + id).apply {
            if (text.isEmpty()) remove("draft:$draftKey") else putString("draft:$draftKey", text)
            if (recovered == null) remove(RecoveredSendPrefix + draftKey) else putString(RecoveredSendPrefix + draftKey, recovered.toString())
        }.apply()
    }

    /**
     * 平文と確認したときの書き込み。下書き（[writeDraft] と同じく、戻した送信の記録も消す）、戻した送信の記録、
     * 送信待ちの追加・削除を 1 回の編集で書く（途中で終了しても、本文・元の ID・送信待ちのどれかだけが残ったり失われたりしない）。
     * 以後の要求は、ここで書いた送信待ちに頼るので、要求の前に [flushInput] で書き終えたかを確かめる。
     */
    fun writeConfirmed(
        drafts: Map<String, String>, recovered: Map<String, JsonObject?>,
        pendingWrites: Map<String, JsonObject>, pendingRemovals: Set<String>,
    ) {
        if (drafts.isEmpty() && recovered.isEmpty() && pendingWrites.isEmpty() && pendingRemovals.isEmpty()) return
        editInput().apply {
            drafts.forEach { (key, text) ->
                draftChanged(key)
                if (text.isEmpty()) remove("draft:$key") else putString("draft:$key", text)
                remove(RecoveredSendPrefix + key)
            }
            // 同じ編集の中では、あとの指定が勝つ（下書きと一緒に消した記録も、ここで書き直せる）。
            recovered.forEach { (key, value) ->
                if (value == null) remove(RecoveredSendPrefix + key) else putString(RecoveredSendPrefix + key, value.toString())
            }
            pendingRemovals.forEach { remove(PendingSendPrefix + it) }
            pendingWrites.forEach { (id, value) -> putString(PendingSendPrefix + id, value.toString()) }
        }.apply()
    }

    /** [clearDraftDurably] が消す前の、入力欄の端末の記録。 */
    class ClearedDraft internal constructor(
        val key: String, internal val draft: String?, internal val recovered: String?, internal val pendingSends: Map<String, String>,
    )

    /** 入力欄に戻した送信の記録（[movePendingSendToDraft]）。下書きと同じく、平文と確認したチャンネルだけ端末に置く。 */
    fun readRecoveredSend(draftKey: String): JsonObject? = pendingSend(accountInput.getString(RecoveredSendPrefix + draftKey, null))

    fun writeRecoveredSend(draftKey: String, value: JsonObject?) {
        editInput().apply {
            if (value == null) remove(RecoveredSendPrefix + draftKey) else putString(RecoveredSendPrefix + draftKey, value.toString())
        }.apply()
    }

    fun readPendingSend(id: String): JsonObject? = pendingSend(accountInput.getString(PendingSendPrefix + id, null))

    fun readPendingSends(): Map<String, JsonObject> = accountInput.all.mapNotNull { (key, value) ->
        if (!key.startsWith(PendingSendPrefix)) null else pendingSend(value)?.let { key.removePrefix(PendingSendPrefix) to it }
    }.toMap()

    private fun pendingSend(value: Any?): JsonObject? =
        (value as? String)?.let { runCatching { json.parseToJsonElement(it).jsonObject }.getOrNull() }

    fun readRecentEmojis(): List<String> =
        accountInput.getString("recent-emojis", null)?.let { saved ->
            runCatching { json.parseToJsonElement(saved).jsonArray.mapNotNull { it.jsonPrimitive.contentOrNull } }.getOrNull()
        }.orEmpty()

    fun writeRecentEmojis(values: List<String>) {
        editInput().putString("recent-emojis", JsonArray(values.map(::JsonPrimitive)).toString()).apply()
    }

    override fun imageFrames(bytes: ByteArray): kotlinx.coroutines.flow.Flow<androidx.compose.ui.graphics.ImageBitmap> =
        kotlinx.coroutines.flow.flow {
            emit(withContext(Dispatchers.Default) { decodeOrientedBitmap(bytes).asImageBitmap() })
        }

    override suspend fun headers() = auth.headers()

    override suspend fun notificationKeywords(change: KeywordChange?): List<NotificationKeyword> =
        (http.engine as SessionHttpEngine).notificationKeywords(base, headers(), change)

    val slackUpload = SlackUpload()

    fun uploadSlackExport(app: Session, uri: Uri) = slackUpload.start(app) { created ->
        uploadExport(app, context.contentResolver, http, uri, created)
    }

    override suspend fun readLinkPreview(url: String): String? = withContext(Dispatchers.IO) { linkPreviews.read(url) }

    override suspend fun writeLinkPreview(url: String, value: String) =
        withContext(Dispatchers.IO) { linkPreviews.write(url, value) }

    override suspend fun updatePendingEncryption(key: String, token: String, id: String?) =
        withContext(Dispatchers.IO) { encryptionHistory.updatePendingEncryption(key, token, id) }

    override suspend fun readEncryptionHistory(key: String): String? = withContext(Dispatchers.IO) { encryptionHistory.read(key) }

    override suspend fun writeEncryptionHistory(key: String, value: String) = withContext(Dispatchers.IO) { encryptionHistory.mergeEncryptionHistory(key, json.parseToJsonElement(value).jsonArray) }

    override suspend fun readCache(key: String): String? =
        withContext(Dispatchers.IO) { cache.read(key) }

    override suspend fun writeCache(key: String, value: String) {
        withContext(Dispatchers.IO) { cache.write(key, value) }
    }

    override suspend fun writeDisplayProjection(key: String, value: String, isCurrent: () -> Boolean) {
        withContext(Dispatchers.IO) { cache.write(key, value, isCurrent = isCurrent) }
    }

    override suspend fun activityPubDisplayGeneration() = withContext(Dispatchers.IO) {
        cache.activityPubGeneration()
    }

    override suspend fun writeActivityPubDisplay(
        key: String, value: String, generation: Long, unavailable: Set<String>,
    ): Boolean {
        withContext(Dispatchers.IO) { cache.writeActivityPub(key, value, generation, unavailable) }
        return true
    }

    override suspend fun acknowledgeActivityPubDisplay(ids: Set<String>, allThroughVersion: Long?, knownUnread: Set<String>) =
        withContext(Dispatchers.IO) { cache.acknowledgeActivityPub(ids, allThroughVersion, knownUnread) }

    override suspend fun revokeActivityPubDisplay(targets: Set<String>, generation: Long?) =
        withContext(Dispatchers.IO) { cache.revokeActivityPub(targets, generation) }

    override suspend fun forgetJoinedThread(id: String) =
        withContext(Dispatchers.IO) { cache.forgetJoinedThread(id) }

    override suspend fun forgetChannelMemberships(ids: Set<String>) =
        withContext(Dispatchers.IO) { cache.forgetMemberships(ids) }

    override suspend fun channelGeneration(id: String): Long = withContext(Dispatchers.IO) {
        runCatching { cache.db.transaction { generation(id) } }.getOrNull() ?: -1L
    }

    internal fun conversationRevision(channel: String): Long = displayReadRevisions[channel] ?: 0L

    suspend fun readConversation(channel: String, slot: ConversationSlot): SavedConversation? {
        val revision = conversationRevision(channel)
        return conversationReads.read(ConversationReadKey(channel, slot, revision, completedWrites.get())) {
            when (slot) {
                ConversationSlot.Main, is ConversationSlot.Replies -> cache.readBaseConversation(channel, slot)
                is ConversationSlot.Focus -> cache.readFocusedConversation(channel, slot)
                else -> cache.readConversation(channel, slot)
            }
        }?.takeIf { conversationRevision(channel) == revision }
    }

    suspend fun writeConversation(
        channel: String, slot: ConversationSlot, generation: Long, raw: String?, position: ConversationViewport?,
        live: Boolean = false, fallbackToResume: Boolean = false,
    ) = withContext(Dispatchers.IO) {
        updateConversation { cache.writeConversation(channel, slot, generation, raw, position, live, fallbackToResume = fallbackToResume) }
    }

    suspend fun saveInferredFocusViewport(
        channel: String, focus: ConversationSlot.Focus, replies: ConversationSlot.Replies, generation: Long,
        position: ConversationViewport,
    ) = withContext(Dispatchers.IO) {
        updateConversation { cache.saveInferredFocusViewport(channel, focus, replies, generation, position) }
    }

    override suspend fun replyHistoryGeneration(channel: String, root: String) =
        withContext(Dispatchers.IO) { cache.replyHistoryGeneration(channel, root) }

    override suspend fun confirmEmptyReplies(
        channel: String, root: String, raw: String?, generation: Long, isCurrent: () -> Boolean,
    ) = withContext(Dispatchers.IO) {
        updateConversation { cache.confirmEmptyReplies(channel, root, raw, generation, isCurrent) }
    }

    override suspend fun saveResumeDisplay(
        channel: String, parent: String?, raw: String, position: ConversationViewport, generation: Long,
        historyGeneration: Long, isCurrent: () -> Boolean,
    ) {
        withContext(Dispatchers.IO) {
            updateConversation {
                cache.writeConversation(channel, ConversationSlot.Resume(parent), generation, raw, position, isCurrent = isCurrent,
                    historyGeneration = historyGeneration, historyParent = parent)
            }
        }
    }

    override suspend fun saveReplyDisplay(
        channel: String, root: String, raw: String, generation: Long, deleted: Set<String>, confirmed: List<Row>, isCurrent: () -> Boolean,
    ) {
        withContext(Dispatchers.IO) {
            updateConversation { cache.saveAcceptedReplies(channel, root, raw, generation, deleted, confirmed, isCurrent) }
        }
    }

    override suspend fun saveHistoryDisplay(
        channel: String, window: MessageHistoryWindow, root: Row?, resume: Boolean, viewport: ConversationViewport?, generation: Long,
        isCurrent: () -> Boolean,
    ) {
        val target = window.targetId ?: return
        val parent = (window.scope as? PageScope.Replies)?.rootId
        val slot = when {
            window.isUnread -> ConversationSlot.Unread(window.cursor)
            resume -> ConversationSlot.Resume(parent)
            else -> ConversationSlot.Focus(target)
        }
        val anchor = viewport?.takeIf { position ->
            (root != null && root.text("id") == position.messageId) || window.rows.any { it.text("id") == position.messageId }
        }
        val position = anchor ?: ConversationViewport(target, 0, false)
        val raw = withContext(Dispatchers.Default) {
            when {
                !resume -> window.encodeDisplayHistory(viewportId = anchor?.messageId, threadRoot = root)
                root != null && parent != null ->
                    encodeDisplayReplies(listOf(root) + window.rows, parent, window.displayPage, position.messageId)
                parent == null -> encodeDisplayMain(window.rows, window.displayPage, position)
                else -> null
            }
        } ?: return
        withContext(Dispatchers.IO) {
            updateConversation {
                cache.writeConversation(channel, slot, generation, raw, anchor, isCurrent = isCurrent,
                    defaultAnchor = target.takeIf { resume }, historyGeneration = window.replyHistoryGeneration, historyParent = parent)
            }
        }
    }

    suspend fun discardSavedMessage(channel: String, id: String, generation: Long) =
        withContext(Dispatchers.IO) { updateConversation { cache.discardMessage(channel, id, generation) } }

    suspend fun discardConversation(channel: String, slot: ConversationSlot, epoch: Long) =
        withContext(Dispatchers.IO) { updateConversation { cache.discardConversation(channel, slot, epoch) } }

    /** Pins only the selected display window for the lifetime of its reader. */
    internal suspend fun observeConversationWindow(
        channel: String, slot: ConversationSlot, protect: Boolean, restore: suspend () -> Unit,
    ) {
        if (!protect) {
            restore()
            return
        }
        val key = channel to slot
        withContext(NonCancellable) {
            conversationWindowLock.withLock {
                val readers = conversationWindowReaders[key] ?: 0
                if (readers == 0) showConversation(channel, slot, true)
                conversationWindowReaders[key] = readers + 1
            }
        }
        try {
            restore()
            awaitCancellation()
        } finally {
            withContext(NonCancellable) {
                conversationWindowLock.withLock {
                    val readers = conversationWindowReaders.getValue(key)
                    if (readers == 1) {
                        conversationWindowReaders.remove(key)
                        showConversation(channel, slot, false)
                    } else conversationWindowReaders[key] = readers - 1
                }
            }
        }
    }

    private suspend fun showConversation(channel: String, slot: ConversationSlot, visible: Boolean) =
        withContext(Dispatchers.IO) { cache.showConversation(channel, slot, visible) }

    override suspend fun saveChannel(key: String, value: String, generation: Long, deleted: Set<String>) =
        withContext(Dispatchers.IO) { updateConversation { cache.write(key, value, generation, deleted) } }

    override suspend fun revokeChannels(ids: Set<String>) {
        withContext(Dispatchers.IO) {
            cache.revoke(ids)
            ids.forEach { id -> displayReadRevisions.merge(id, 1L, Long::plus) }
        }
    }

    override suspend fun showChannel(id: String, visible: Boolean) = withContext(Dispatchers.IO) {
        cache.show(id, visible)
    }

    override suspend fun removeCache(key: String) = withContext(Dispatchers.IO) { cache.delete(key) }

    fun close() {
        displayReadScope.cancel()
        images.close()
    }

    suspend fun clearMediaCache() = withContext(NonCancellable + Dispatchers.IO) {
        videoPreviewFiles.clear(context.cacheDir)
        AndroidImageCache.clearAccount(imageDirectory)
    }

    private suspend fun clear() = withContext(NonCancellable + Dispatchers.IO) {
        // logout closes the session scope; deletion must still finish, off the UI thread.
        close()
        encryptionHistory.clear()
        linkPreviews.clear()
        previewLock.withLock {
            previewsClosed = true
            previewDirectory.deleteRecursively()
            deleteLegacyPreviewFiles(previewRoot)
        }
        files.clear()
        editInput().clear().commit()
    }

    override fun uuid() = UUID.randomUUID().toString()

    override fun now() = Instant.now().toString()

    override fun activeChannelId(env: Environment): String? =
        if (screens.visible) screens.current?.navigation?.channelId else null

    override fun navigate(path: String) { screen.navigation.navigate(path) }

    override fun navigate(path: String, state: Row) { screen.navigation.navigate(path, state) }

    override fun replace(path: String) { screen.navigation.replace(path) }

    fun online(value: Boolean) {
        env = env.copy(online = value)
    }

    fun visible(value: Boolean) {
        env = env.copy(visible = value, reducedMotion = reducedMotion())
    }

    fun systemDark(value: Boolean) {
        if (env.theme == "system") env = env.copy(dark = value)
    }

    /** 辞書は Main で選び、表示変換からは選択後の辞書だけを参照する。 */
    fun conversationLabels(locale: String): (String) -> String {
        val dictionary = dictionaries.getOrPut(locale) { readAndroidDictionary(context, locale) }
        return { key -> translateDictionary(dictionary, locale, key, emptyMap()) }
    }

    override fun translate(key: String, args: Map<String, String>): String {
        val locale = env.locale
        val dictionary = dictionaries.getOrPut(locale) { readAndroidDictionary(context, locale) }
        return translateDictionary(dictionary, locale, key, args)
    }

    private fun format(timestamp: String, pattern: String) = androidFormatTimestamp(timestamp, pattern, env.locale)

    override fun time(timestamp: String) = format(timestamp, "HH:mm")

    override fun relativeTimestamp(timestamp: String): String =
        androidRelativeTimestamp(timestamp, System.currentTimeMillis(), env.locale) ?: fullTimestamp(timestamp)

    override fun day(timestamp: String) = format(timestamp, "yyyy/MM/dd")

    override fun previousDay(timestamp: String): String {
        val millis = timestampMillis(timestamp) ?: return timestamp
        return day(
            Instant.ofEpochMilli(millis)
                .atZone(ZoneId.systemDefault())
                .minusDays(1)
                .toInstant()
                .toString()
        )
    }

    override fun action(name: String) {
        when {
            name == "back" -> screen.navigation.back()
            name == "haptic:longPress" && env.operationHaptics ->
                screen.activity.window.decorView.performHapticFeedback(android.view.HapticFeedbackConstants.LONG_PRESS)
            name == "haptic:threshold" && env.operationHaptics ->
                screen.activity.window.decorView.performHapticFeedback(android.view.HapticFeedbackConstants.CLOCK_TICK)
            name == "toggleSwipeReply" -> updateInteraction("swipe-reply", !env.swipeReply)
            name == "toggleOperationHaptics" -> {
                updateInteraction("operation-haptics", !env.operationHaptics)
                if (env.operationHaptics) screen.activity.window.decorView.performHapticFeedback(android.view.HapticFeedbackConstants.CLOCK_TICK)
            }
            name.startsWith("open:") -> open(name.removePrefix("open:"))
            name.startsWith("theme:") -> {
                val theme = name.removePrefix("theme:")
                prefs.edit().putString("theme", theme).apply()
                env =
                    env.copy(
                        theme = theme,
                        dark = androidDark(theme, (context.resources.configuration.uiMode and 48) == 32),
                    )
            }
            // 「端末の言語に従う」。保存した言語を消し、端末の言語から決め直す。
            name == "locale:system" -> {
                prefs.edit().remove("locale").apply()
                savedLocale = null
                env = env.copy(locale = deviceLocale())
            }
            name.startsWith("locale:") -> {
                val locale = name.removePrefix("locale:").takeIf { it in appLocales } ?: return
                prefs.edit().putString("locale", locale).apply()
                savedLocale = locale
                env = env.copy(locale = locale)
            }
            name.startsWith("fileRelease:") -> files.remove(name.removePrefix("fileRelease:"))
        }
    }

    private fun updateInteraction(key: String, enabled: Boolean) {
        prefs.edit().putBoolean(key, enabled).apply()
        env = when (key) {
            "swipe-reply" -> env.copy(swipeReply = enabled)
            else -> env.copy(operationHaptics = enabled)
        }
    }

    fun openInBrowser(uri: Uri, source: ActivityActions = screen) {
        if (!source.activity.openExternalBrowser(uri)) toast(translate("android.login.reauth.browserUnavailable", emptyMap()))
    }

    private fun open(url: String, source: ActivityActions = screen) {
        val absolute = if (url.startsWith('/')) endpoint(base, url) else url
        require(Url(absolute).protocol in listOf(URLProtocol.HTTPS, URLProtocol.HTTP))
        val uri = Uri.parse(absolute)
        // 「ブラウザーで投稿を開く」など、外部表示を選んだときは自分の App Links に戻さない。
        if (uri.scheme == "https" && uri.host.equals(works.zli.zoo.BuildConfig.REAUTH_HOST, ignoreCase = true) &&
            (uri.path.orEmpty().startsWith("/home/posts/") || uri.path.orEmpty().startsWith("/channels/"))
        ) {
            openInBrowser(uri, source)
            return
        }
        source.activity.startActivity(Intent(Intent.ACTION_VIEW, uri))
    }

    override suspend fun rasterizeSvg(svg: String, width: Int, height: Int): ByteArray =
        withContext(Dispatchers.Default) {
            val bitmap =
                android.graphics.Bitmap.createBitmap(
                    width,
                    height,
                    android.graphics.Bitmap.Config.ARGB_8888,
                )
            try {
                com.caverock.androidsvg.SVG.getFromString(svg)
                    .renderToCanvas(android.graphics.Canvas(bitmap))
                java.io.ByteArrayOutputStream().use { output ->
                    bitmap.compress(android.graphics.Bitmap.CompressFormat.PNG, 100, output)
                    output.toByteArray()
                }
            } finally {
                bitmap.recycle()
            }
        }

    suspend fun restoreHomeImage(media: zoo.android.ui.TimelineMedia, decoded: DecodedImageCache): androidx.compose.ui.graphics.ImageBitmap? =
        cachedHomeImage(base, images, media, decoded)

    override suspend fun image(url: String): ByteArray =
        mediaProxy.image(url, http, images, env.online)

    override suspend fun refreshImage(url: String): ByteArray =
        mediaProxy.image(url, http, images, env.online, bypassCache = true)

    override suspend fun discardUndecodableImage(url: String, attachmentKey: String?, bytes: ByteArray) {
        val source = if (attachmentKey != null) url else normalizedImageSource(base, url)?.toString() ?: return
        images.discardUndecodableImage(source, attachmentKey, bytes)
    }

    override suspend fun cachedAttachmentPreview(cacheKey: String): ByteArray? =
        images.cachedAttachmentPreview(cacheKey)

    override suspend fun removeAttachmentImages(id: String) = images.removeAttachmentImages(id)

    override suspend fun allowAttachmentImages(id: String) = images.allowAttachmentImages(id)

    override suspend fun attachmentImage(url: String, cacheKey: String?, retry: Boolean): ByteArray =
        images.signedImage(url, cacheKey, retry)

    override suspend fun invoke(name: String, payload: String): String =
        when (name) {
            "logout" -> {
                val source = screen
                val manager = e2ee
                // 件数を数える前に to-device の処理を止める（数えたあとで増えた鍵を、確かめずに消さないため）。
                val count = manager?.prepareLogout() ?: 0
                // 終わっていない失効があれば、進み具合が消えることを先に確かめる（Web の `logout.revocation*`）。
                val revocationPending = manager?.revocationPendingForLogout() == true
                if (screens.current !== source ||
                    revocationPending && !source.confirmUnbackedKeys(REVOCATION_PENDING_PROMPT) ||
                    count != 0 && !source.confirmUnbackedKeys(count)
                ) {
                    // 取りやめたら、to-device の処理に戻る。
                    manager?.cancelLogout()
                } else {
                    // 端末削除中に認証が切れても、表示ストアの削除はすでに確定している。
                    folders.beginLogout()
                    withContext(NonCancellable + Dispatchers.IO) { folders.logout() }
                    try {
                        manager?.destroyForLogout()
                    } finally {
                        try { logout() } finally { clear() }
                    }
                }
                "{}"
            }
            "copy" -> {
                (context.getSystemService(ClipboardManager::class.java)).setPrimaryClip(
                    ClipData.newPlainText("Zoo", payload)
                )
                "{}"
            }
            "capabilities" -> "{\"pushSupported\":false,\"installAvailable\":false}"
            "storageRead" -> prefs.getString(accountPreferenceKey(payload), "").orEmpty()
            "storageWrite" -> {
                val data = json.parseToJsonElement(payload).jsonObject
                prefs
                    .edit()
                    .putString(accountPreferenceKey(data.text("key")), data.text("value"))
                    .apply()
                "{}"
            }
            "publicGet" -> {
                val url = json.parseToJsonElement(payload).jsonObject.text("url")
                require(Url(url).protocol == URLProtocol.HTTPS)
                val response = http.get(url)
                check(response.status.value in 200..299)
                zoo.obj(
                        "body" to response.bodyAsText(),
                        "contentType" to response.headers["Content-Type"].orEmpty(),
                    )
                    .toString()
            }
            "redirect" -> {
                open(payload)
                "{}"
            }
            "previewSave" -> {
                val data = json.parseToJsonElement(payload).jsonObject
                require(data.text("base64").length <= 24 * 1024 * 1024)
                val bytes = android.util.Base64.decode(data.text("base64"), android.util.Base64.DEFAULT)
                require(bytes.size <= 16 * 1024 * 1024)
                attachments().shareFile(bytes, data.text("name"), data.text("type"))
                "{}"
            }
            "recentPhotos" -> recentPhotos.list()
            "requestRecentPhotos" -> {
                screen.requestRecentPhotos()
                recentPhotos.list()
            }
            "pickRecentPhoto" -> registerFiles(listOf(recentPhotos.select(payload.toLong())), mediaStoreId = payload)
            "pickFiles" -> registerFiles(screen.chooseFiles(json.parseToJsonElement(payload).jsonObject.flag("photos")).take(10))
            "fileRead" ->
                android.util.Base64.encodeToString(readFile(payload), android.util.Base64.NO_WRAP)
            "filePut" -> {
                val data = json.parseToJsonElement(payload).jsonObject
                val url = data.text("url")
                require(Url(url).protocol == URLProtocol.HTTPS)
                val response =
                    http.put(url) {
                        contentType(ContentType.parse(data.text("type")))
                        setBody(readFile(data.text("id")))
                    }
                check(response.status.value in 200..299)
                "{}"
            }
            "refreshUser" -> "{}" // Profile updates are rendered by the shared users Shape.
            else -> error("Android では未対応の操作です: $name")
        }

    @androidx.annotation.RequiresApi(android.os.Build.VERSION_CODES.Q)
    private suspend fun writeToDownloads(name: String, type: String, write: (java.io.OutputStream) -> Unit) {
        val fileName = downloadFileName(name)
        withContext(Dispatchers.IO) {
            val resolver = context.contentResolver
            val values = android.content.ContentValues().apply {
                put(android.provider.MediaStore.Downloads.DISPLAY_NAME, fileName)
                put(android.provider.MediaStore.Downloads.MIME_TYPE, type.ifEmpty { "application/octet-stream" })
                put(android.provider.MediaStore.Downloads.IS_PENDING, 1)
            }
            val uri = checkNotNull(resolver.insert(android.provider.MediaStore.Downloads.EXTERNAL_CONTENT_URI, values))
            try {
                checkNotNull(resolver.openOutputStream(uri)).use(write)
                resolver.update(uri, android.content.ContentValues().apply {
                    put(android.provider.MediaStore.Downloads.IS_PENDING, 0)
                }, null, null)
            } catch (failure: Exception) {
                resolver.delete(uri, null, null)
                throw failure
            }
            // 同じ名前があると MediaStore が「report (1).pdf」のように付け直すので、確定した名前を読む。
            resolver.query(uri, arrayOf(android.provider.MediaStore.Downloads.DISPLAY_NAME), null, null, null)?.use { row ->
                if (row.moveToFirst()) row.getString(0) else null
            } ?: fileName
        }.let { savedName ->
            withContext(Dispatchers.Main) { toast(translate("attachments.downloadSaved", mapOf("name" to savedName))) }
        }
    }

    /**
     * このアプリが DownloadManager に頼み、まだファイルになっていない（待機・取得中・一時停止の）保存の名前。
     * 終わったものはファイルの有無で確かめるので、履歴全体は読まない。
     */
    private fun inFlightDownloadTitles(manager: android.app.DownloadManager): Set<String> = buildSet {
        val query = android.app.DownloadManager.Query().setFilterByStatus(
            android.app.DownloadManager.STATUS_PENDING or android.app.DownloadManager.STATUS_RUNNING or
                android.app.DownloadManager.STATUS_PAUSED,
        )
        manager.query(query)?.use { rows ->
            val title = rows.getColumnIndex(android.app.DownloadManager.COLUMN_TITLE)
            while (title >= 0 && rows.moveToNext()) rows.getString(title)?.let(::add)
        }
    }

    fun toast(text: String) = android.widget.Toast.makeText(context, text, android.widget.Toast.LENGTH_SHORT).show()

    private fun downloadFileName(name: String): String =
        sharedFileName(name.substringAfterLast('/').substringAfterLast('\\').replace(Regex("[\\p{Cntrl}]"), "_"))
            .ifBlank { "attachment" }

    /**
     * 端末の非公開キャッシュにファイルを書き、共有の画面で開く（プレビューの保存と、復号した暗号化の添付。
     * 暗号化の添付は平文を文字列にしないで、そのまま書く）。キャッシュは 64 MiB と 1 日までに保つ。
     */
    private suspend fun stageFile(bytes: ByteArray, name: String): Uri {
        require(bytes.size <= 64 * 1024 * 1024)
        return stageInto(bytes.size.toLong(), name) { it.writeBytes(bytes) }
    }

    /** [write] で共有用の場所に書き、FileProvider の URI を返す。古いものから消して 64 MiB と 1 日までに保つ。 */
    private suspend fun stageInto(size: Long, name: String, write: (java.io.File) -> Unit): Uri {
        val target = withContext(Dispatchers.IO) {
            previewLock.withLock {
                check(!previewsClosed)
                deleteLegacyPreviewFiles(previewRoot)
                val directory = previewDirectory.apply { mkdirs() }
                // Share only user-selected files, retaining at most 64 MiB in the private cache.
                val existing = directory.listFiles().orEmpty().sortedBy { it.lastModified() }.toMutableList()
                var total = existing.sumOf { it.length() }
                while (existing.isNotEmpty() && (total + size > 64 * 1024 * 1024 || existing.first().lastModified() < System.currentTimeMillis() - 86_400_000)) {
                    val old = existing.removeAt(0); total -= old.length(); old.delete()
                }
                val safeName = sharedFileName(name.substringAfterLast('/').substringAfterLast('\\').replace(Regex("[\\p{Cntrl}]"), "_"))
                java.io.File(directory, "${UUID.randomUUID()}-$safeName").also { file ->
                    try { write(file) } catch (failure: Throwable) { file.delete(); throw failure }
                }
            }
        }
        return androidx.core.content.FileProvider.getUriForFile(
            context, "${context.packageName}.preview-files", target,
        )
    }

    fun attachments(source: ActivityActions? = null) = Attachments(screens.bind(source ?: screen))

    /** 取得・復号・ファイルの準備を待つ間に最前面が変わっても、開始元だけに渡す。 */
    inner class Attachments(private val resolve: () -> ActivityActions) {
        private fun owner(): ActivityActions {
            val source = resolve()
            if (source.activity.isFinishing || source.activity.isDestroyed) throw CancellationException("Screen closed")
            return source
        }

        suspend fun saveFile(bytes: ByteArray, name: String, type: String) = owner().saveFile(bytes, name, type)

        fun open(url: String) = this@AndroidPlatform.open(url, owner())

        fun toast(text: String) {
            owner()
            this@AndroidPlatform.toast(text)
        }

        /**
         * 添付を端末の「ダウンロード」に保存する（iOS の「ファイルに保存」に当たる）。Android 10 以降は DownloadManager が
         * 保存先の権限なしで書き込み、完了を通知する。それより前は保存先に権限が要るので、従来どおりブラウザーで開く。
         */
        suspend fun downloadAttachment(url: String, name: String) {
            val absolute = if (url.startsWith('/')) endpoint(base, url) else url
            // ブラウザーに渡す経路は open() の検証（HTTP・HTTPS）に任せる。開発用の HTTP のストレージもここで開ける。
            // DownloadManager には HTTPS だけを渡す。開発用の HTTP のストレージは、Android 10 以降でもブラウザーで保存する。
            if (android.os.Build.VERSION.SDK_INT < android.os.Build.VERSION_CODES.Q || Url(absolute).protocol != URLProtocol.HTTPS) {
                open(absolute); return
            }
            owner()
            val manager = context.getSystemService(android.app.DownloadManager::class.java)
            @Suppress("DEPRECATION")
            val directory = android.os.Environment.getExternalStoragePublicDirectory(android.os.Environment.DIRECTORY_DOWNLOADS)
            // DownloadManager は同じ名前のファイルを上書きしないので、既にある名前なら「report (1).pdf」のように変える。
            // 名前の確認（DownloadManager の問い合わせとファイルの有無）と登録は、メインスレッドを止めないよう IO で行う。
            val fileName = reserveDownloadName(downloadFileName(name), Dispatchers.IO,
                inFlight = { inFlightDownloadTitles(manager) },
                exists = { java.io.File(directory, it).exists() },
            ) { fileName ->
                manager.enqueue(android.app.DownloadManager.Request(Uri.parse(absolute))
                    .setTitle(fileName)
                    .setNotificationVisibility(android.app.DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
                    .setDestinationInExternalPublicDir(android.os.Environment.DIRECTORY_DOWNLOADS, fileName))
            }
            toast("${translate("attachments.downloading", emptyMap())}: $fileName")
        }

        /** 復号した添付などを、端末の「ダウンロード」に書き込む。Android 10 より前は共有から保存先を選ぶ。 */
        suspend fun saveToDownloads(bytes: ByteArray, name: String, type: String) {
            require(bytes.size <= 64 * 1024 * 1024)
            if (android.os.Build.VERSION.SDK_INT < android.os.Build.VERSION_CODES.Q) { shareFile(bytes, name, type); return }
            owner()
            writeToDownloads(name, type) { it.write(bytes) }
        }

        /** 端末にあるファイル（表示のために取得した PDF など）を「ダウンロード」に写す。中身はヒープに読まず、ストリームで写す。 */
        suspend fun saveToDownloads(source: java.io.File, name: String, type: String) {
            require(withContext(Dispatchers.IO) { source.length() } <= 64 * 1024 * 1024)
            if (android.os.Build.VERSION.SDK_INT < android.os.Build.VERSION_CODES.Q) { shareFile(source, name, type); return }
            owner()
            writeToDownloads(name, type) { output -> source.inputStream().use { it.copyTo(output) } }
        }

        suspend fun shareFile(bytes: ByteArray, name: String, type: String) = openShare(stageFile(bytes, name), name, type)

        /** 端末にあるファイルを共有する。中身をヒープに読まず、共有用の場所へストリームで写す（大きな PDF でもメモリを使わない）。 */
        suspend fun shareFile(source: java.io.File, name: String, type: String) {
            val size = withContext(Dispatchers.IO) { source.length() }
            require(size <= 64 * 1024 * 1024)
            openShare(stageInto(size, name) { target -> source.inputStream().use { input -> target.outputStream().use { input.copyTo(it) } } }, name, type)
        }

        private suspend fun openShare(uri: Uri, name: String, type: String) {
            withContext(Dispatchers.Main) {
                val share = fileShareIntent(context.contentResolver, uri, name, type)
                owner().activity.startActivity(Intent.createChooser(share, name))
            }
        }

        suspend fun previewFile(bytes: ByteArray, name: String, type: String) {
            val uri = stageFile(bytes, name)
            withContext(Dispatchers.Main) {
                val preview = Intent(Intent.ACTION_VIEW).setDataAndType(uri, type)
                    .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                owner().activity.startActivity(preview)
            }
        }
    }

    internal suspend fun registerFiles(selected: List<Uri>, mediaStoreId: String? = null): String {
        val rows =
            withContext(Dispatchers.IO) {
                selected.map { uri ->
                    val id = uuid()
                    var name = "attachment"
                    var size = 0L
                    context.contentResolver
                        .query(
                            uri,
                            arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE),
                            null,
                            null,
                            null,
                        )
                        ?.use { cursor ->
                            if (cursor.moveToFirst()) {
                                name = cursor.getString(0)
                                size = cursor.getLong(1)
                            }
                        }
                    zoo.obj(
                        "id" to id,
                        "name" to name,
                        "size" to size,
                        "type" to context.contentResolver.getType(uri).orEmpty(),
                        "media_store_id" to mediaStoreId,
                    )
                }
            }
        val response = buildJsonObject {
                put("origin", "pick")
                put("files", JsonArray(rows))
            }
            .toString()
        rows.zip(selected).forEach { (row, uri) -> files[row.text("id")] = uri }
        return response
    }

    private suspend fun readFile(id: String): ByteArray =
        withContext(Dispatchers.IO) {
            val uri = files[id] ?: error("ファイルを選び直してください")
            context.contentResolver.openInputStream(uri)!!.use { stream ->
                val output = java.io.ByteArrayOutputStream()
                val buffer = ByteArray(8192)
                while (true) {
                    val count = stream.read(buffer)
                    if (count < 0) break
                    require(output.size() + count <= 50 * 1024 * 1024) { "添付ファイルは50 MiB以内です" }
                    output.write(buffer, 0, count)
                }
                output.toByteArray()
            }
        }
}

/** 保存の名前を選んでから DownloadManager に登録するまでを、保存ごとに順に行う（同時に押しても同じ名前を選ばない）。 */
private val downloadNameLock = kotlinx.coroutines.sync.Mutex()

/**
 * 「ダウンロード」で使われていない名前を選び、[register] で保存を頼む。名前の確認と登録は [io] で続けて行う
 * （DownloadManager の問い合わせとファイルの有無の確認を、メインスレッドで行わない）。[lock] で保存ごとに順に行い、
 * 次の保存は先の登録（取得中の名前）を見て別の名前を選ぶ。
 */
internal suspend fun reserveDownloadName(
    name: String,
    io: kotlin.coroutines.CoroutineContext,
    inFlight: () -> Set<String>,
    exists: (String) -> Boolean,
    lock: kotlinx.coroutines.sync.Mutex = downloadNameLock,
    register: (String) -> Unit,
): String = withContext(io) {
    lock.withLock {
        val queued = inFlight()
        uniqueFileName(name) { it in queued || exists(it) }.also(register)
    }
}

/** 使われていない名前にする。拡張子の前に「 (1)」「 (2)」…を足す（Android の「ダウンロード」と同じ付け方）。 */
internal fun uniqueFileName(name: String, taken: (String) -> Boolean): String {
    if (!taken(name)) return name
    val dot = name.lastIndexOf('.').takeIf { it > 0 } ?: name.length
    val stem = name.substring(0, dot)
    val extension = name.substring(dot)
    return (1..999).asSequence().map { "$stem ($it)$extension" }.firstOrNull { !taken(it) }
        ?: "$stem (${System.currentTimeMillis()})$extension"
}

/**
 * 共有のために書くファイルの名前（UUID とハイフンの 37 バイトを足して、ファイル名の上限 255 バイトに収める）。
 * 短い名前はそのまま使い、長い名前は文字の途中で切らずに縮め、拡張子は残す。
 */
internal fun sharedFileName(name: String, maxBytes: Int = 255 - 37): String {
    fun bytes(value: String) = value.toByteArray(Charsets.UTF_8).size
    val clean = name.ifEmpty { "attachment" }
    if (bytes(clean) <= maxBytes) return clean
    val dot = clean.lastIndexOf('.')
    val extension = if (dot > 0 && bytes(clean.substring(dot)) <= 32) clean.substring(dot) else ""
    val budget = maxBytes - bytes(extension)
    val stem = StringBuilder()
    var used = 0
    var index = 0
    // 拡張子を残せないときは、縮めた末尾が新しい拡張子（`.exe` など）にならないよう、ドットを `_` にする。
    val base = clean.substring(0, clean.length - extension.length).let { if (extension.isEmpty()) it.replace('.', '_') else it }
    while (index < base.length) {
        val end = base.offsetByCodePoints(index, 1)
        val size = bytes(base.substring(index, end))
        if (used + size > budget) break
        stem.append(base, index, end)
        used += size
        index = end
    }
    return (stem.toString() + extension).ifEmpty { "attachment" }
}

/** ログアウトの確認で、終わっていない失効があることを知らせる（鍵の件数の代わりに渡す値）。 */
internal const val REVOCATION_PENDING_PROMPT = Int.MIN_VALUE


internal fun fileShareIntent(resolver: android.content.ContentResolver, uri: Uri, name: String, mime: String): Intent =
    Intent(Intent.ACTION_SEND).apply {
        type = mime.ifEmpty { "application/octet-stream" }
        putExtra(Intent.EXTRA_STREAM, uri)
        putExtra(Intent.EXTRA_TITLE, name)
        clipData = android.content.ClipData.newUri(resolver, name, uri)
        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
    }

internal fun deleteLegacyPreviewFiles(root: java.io.File) {
    root.listFiles()?.forEach { if (it.isFile) it.delete() }
}

private const val PendingSendPrefix = "pending-send:"
private const val RecoveredSendPrefix = "recovered-send:"
