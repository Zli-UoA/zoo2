package zoo.android

import androidx.compose.runtime.*
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import zoo.*
import zoo.android.ui.*

/** 一つのウィンドウの会話とスレッドの下書き、送信順、接続をまたぐ送信結果の照合を管理する。 */
class ConversationOutbox(
    private val app: Session,
    private val platform: ScreenPlatform,
    private val navigation: NavigationHistory,
    private val entries: PendingEntryMapper,
    private val pendingDm: (String) -> Row?,
    private val loadThread: suspend (String) -> Unit,
    startupChannelDrafts: Map<String, InputState> = emptyMap(),
    startupSends: List<StartupAction.Send> = emptyList(),
    startupRecoveredSends: Map<String, RecoveredSend?> = emptyMap(),
    private val syncedChannelRows: kotlinx.coroutines.flow.StateFlow<List<Row>?> = app.repo.channels.synchronizedRows,
    private val currentJoinedChannels: () -> Set<String>? = {
        syncedJoinedChannels(app.repo.members.connectionRows.value, app.config.userId)
    },
) : ConversationDrafts {
    val attachments = ConversationAttachments(app, platform)

    fun markPrivate(channel: String) {
        memoryOnlyDraftChannels.add(channel)
    }

    fun purgeEncryptedDrafts(channels: List<Row>) = purgeEncryptedDrafts(channels, app.repo.channels.synchronizedRows.value)

    private val drafts = mutableStateMapOf<String, InputState>().apply { putAll(startupChannelDrafts) }

    /**
     * 今のセッションで同期した一覧（`synchronizedRows`）から、通常の平文チャンネル（DM・暗号化でない）と確認したチャンネル。
     * 下書きと送信待ちの本文は、ここに入ったチャンネルの分だけ端末に書く（[persistable]）。確認するまで（キャッシュの一覧だけ
     * 見えている間や、送信先が一覧に無いとき）はメモリにだけ持ち、確認できたら書く（[confirmDraftChannels]）。
     */
    private val confirmedPlainChannels = mutableSetOf<String>()

    /** 下書き・送信待ちの本文を端末に書いてよいか（確認済みの平文チャンネルで、DM・暗号化と分かっていない）。 */
    private fun persistable(key: String): Boolean = key.substringBefore(':') in confirmedPlainChannels && !memoryOnlyDraft(key)

    /**
     * 会話とスレッドの下書き。本文だけを端末（アカウント単位の保存先）にも残し、アプリを閉じても戻せるようにする
     * （iOS と同じ）。まだ触っていない会話は、保存した本文から始める。送信すると消す。
     * 暗号化チャンネル・DM の下書きは平文で端末に残さず、メモリにだけ持つ（docs/e2ee.md の「平文を残さない」）。
     * DM は平文でも作れる（`createDm` の `encrypted` が false）ので、暗号化の有無によらずメモリだけにする。
     */
    private val draftVersions = mutableMapOf<String, Long>()
    // snapshotFlow also reads drafts. Invalidate the plain cache without writing Compose state during a read.
    private val invalidatedDrafts = mutableSetOf<String>()
    override fun draft(key: String): InputState {
        val version = platform.draftVersion(key)
        if (draftVersions.put(key, version)?.let { it != version } == true && !memoryOnlyDraft(key)) {
            loadedDrafts.remove(key)
            recoveredSends.remove(key)
            draftSources.remove(key)
            invalidatedDrafts.add(key)
        }
        val local = drafts[key]
        if (local != null && key !in invalidatedDrafts) return local
        return InputState(text = loadedDrafts.getOrPut(key) { platform.readDraft(key) })
    }

    /**
     * 端末から読み込んだ下書き（まだ入力していない会話の分）。読み込んだ本文は、暗号化と分かって端末の保存値を消したあとも
     * メモリ上の下書きとして残す（未編集の復元本文を失わない）。状態ではなくキャッシュなので、描画中に書いてよい。
     */
    private val loadedDrafts = mutableMapOf<String, String>()

    /** 暗号化チャンネル・DM の、端末に保存した下書きと送信待ちの本文を消す。下書きの本文は先にメモリへ移して残す。 */
    private fun purgeChannelDrafts(channels: Set<String>) {
        if (channels.isEmpty()) return
        platform.readChannelDrafts(channels).forEach { (key, text) -> loadedDrafts.putIfAbsent(key, text) }
        // 初めて DM・暗号化と分かったチャンネルは、メモリ上で消したものがなくても、書き終えたかを確かめる（前に apply で消した
        // 下書きが端末へ書けていなければ、平文が残っている）。書けなければ、書き終えるまで確かめ直す。
        platform.clearChannelDrafts(channels)
        flushInputLater()
        heldPendingSends.entries.removeAll { it.value.substringBefore(':') in channels }
    }

    /** `persist = false` は、端末への保存を呼び出し側が送信待ちの本文と一緒に書くとき。 */
    fun changeText(key: String, text: String) = putDraft(key, draft(key).copy(text = text))

    override fun putDraft(key: String, value: InputState, persist: Boolean) {
        val previous = draft(key).text
        invalidatedDrafts.remove(key)
        drafts[key] = value
        // 本文を変えたら（全部消したときも）、戻した送信の元の ID は使わない（後で同じ文面を別件として送ったときに、古い ID を
        // 使わない）。戻したときは、本文を入れたあとに元の ID を付け直す（[recoverPendingSend]）。
        if (value.text != previous) recoveredSends[key] = null
        // 入力欄を空にしたら、復元元の送信待ちとの関係も外す（以後に入力した本文は、新しく書いたものとして扱う）。
        if (value.text.isEmpty() && previous.isNotEmpty()) draftSources.remove(key)
        val channel = key.substringBefore(':')
        if (memoryOnlyDraft(key)) { if (purgedDraftChannels.add(channel)) purgeChannelDrafts(setOf(channel)) }
        else if (persist && persistable(key) && value.text != previous) {
            platform.writeDraft(key, value.text)
            draftVersions[key] = platform.draftVersion(key)
        }
    }

    /** 送信待ちの本文を入力欄へ戻す。端末の記録は 1 回の書き込みで移す。 */
    private fun recoverPendingSend(id: String, key: String, text: String, persisted: Boolean, recovered: RecoveredSend) {
        // 同じ内容をそのまま送り直すときは、元の送信 ID を使う（元の送信が後から届いていても、二重にしない）。
        // 本文を入れた（本文の変更で印が外れた）あとに付ける。添付だけの送信（本文が空）でも同じ。
        if (persisted && persistable(key)) {
            putDraft(key, InputState(text), persist = false)
            recoveredSends[key] = recovered
            draftSources.remove(key)
            platform.movePendingSendToDraft(id, key, text, recovered.json())
            draftVersions[key] = platform.draftVersion(key)
        } else if (persisted && !memoryOnlyDraft(key)) {
            // まだ平文と確認していない。本文はメモリに戻し、端末の送信待ちは確認できるまで残す。
            putDraft(key, InputState(text))
            recoveredSends[key] = recovered
            heldPendingSends[id] = key
            draftSources[key] = id
        } else {
            putDraft(key, InputState(text))
            recoveredSends[key] = recovered
            draftSources.remove(key)
            if (persisted) platform.removePendingSend(id)
            if (persistable(key)) platform.writeRecoveredSend(key, recovered.json())
        }
    }

    /** 暗号化を確認したチャンネル（このセッションで端末の下書きを消し終えたもの）。 */
    private val purgedDraftChannels = mutableSetOf<String>()

    /**
     * 平文のときに端末へ保存した下書きを、暗号化に切り替わったと分かった時点で、チャンネル本体と配下の全スレッドの分まで消す。
     * 開いていないスレッドの下書きも残さない。チャンネル一覧が変わるたびに呼ぶ。
     */
    override fun purgeEncryptedDrafts(channels: List<Row>, synced: List<Row>?) {
        // 暗号化の判定は一覧を 1 回だけ走査して求める（行ごとに isEncryptedChannel を呼ぶと一覧の長さの 2 乗になる）。
        val encrypted = app.encryptedChannelIds(channels)
        val purge = mutableSetOf<String>()
        channels.forEach { row ->
            val id = row.text("id")
            if (id.isBlank()) return@forEach
            if (id in encrypted || row.isDmChannel()) memoryOnlyDraftChannels.add(id)
            if (id in memoryOnlyDraftChannels && purgedDraftChannels.add(id)) purge += id
        }
        // 端末の保存値は、消すチャンネルをまとめて 1 回だけ走査する。
        purgeChannelDrafts(purge)
        confirmDraftChannels(synced)
    }

    /**
     * 保存を待っている下書きのチャンネルを、今の接続で同期した一覧で確かめる。通常の平文チャンネルなら、メモリの下書き
     * （空にした・送ったものは空として）を端末に書く。DM・暗号化ならメモリにだけ残す。一覧に無いものは待ち続ける。
     */
    fun confirmDraftChannels(synced: List<Row>?) {
        // 前に端末へ書けなかった書き込み（確認・下書きの削除・暗号化と分かったチャンネルの消去）は、書き終えるまで同期のたびに
        // 確かめ直す（メモリ上の値は書いてあるので、書き終えるのを待つだけでよい）。
        if (platform.inputUnflushed) flushInputLater()
        if (synced == null) return
        // 暗号化は一覧から 1 回で求めた集合で判定し、保存を待っているものは、新しく確認したチャンネルの分だけまとめて照合する
        // （チャンネルごとに一覧や下書きを走査しない）。
        val encrypted = app.encryptedChannelIds(synced)
        val memoryOnly = mutableSetOf<String>()
        val purge = mutableSetOf<String>()
        val plain = mutableSetOf<String>()
        synced.forEach { row ->
            val id = row.text("id")
            if (id.isBlank()) return@forEach
            if (id in encrypted || row.isDmChannel()) {
                // 平文と確認したあとに暗号化されたチャンネルも、以後は端末に書かない。
                confirmedPlainChannels.remove(id)
                memoryOnlyDraftChannels.add(id)
                memoryOnly += id
                if (purgedDraftChannels.add(id)) purge += id
            } else if (confirmedPlainChannels.add(id) && id !in memoryOnlyDraftChannels && pendingDm(id) == null) plain += id
        }
        purgeChannelDrafts(purge)
        fun channelOf(key: String) = key.substringBefore(':')
        if (memoryOnly.isNotEmpty()) {
            // 確認前に送った本文も、端末には書かずにメモリにだけ残す。戻すまで残していた前回の送信待ちは消す。
            deferredPendingSends.entries.removeAll { channelOf(it.value.key) in memoryOnly }
            heldPendingSends.entries.removeAll { (sendId, key) ->
                (channelOf(key) in memoryOnly).also { if (it) platform.removePendingSend(sendId) }
            }
        }
        if (plain.isEmpty()) return
        // 下書き・戻した送信の記録・送信待ちは、まとめて 1 回の編集で書く（途中で終了しても、本文と元の ID を失わず、
        // 下書きと送信待ちの両方にも残らない）。
        val draftWrites = mutableMapOf<String, String>()
        drafts.forEach { (key, value) ->
            if (key !in invalidatedDrafts && channelOf(key) in plain && value.text != platform.readDraft(key)) draftWrites[key] = value.text
        }
        // 戻した送信の記録も、メモリの状態（使った・消したものは null）に合わせる。
        val recoveredWrites = recoveredSends.filterKeys { channelOf(it) in plain }.mapValues { (_, recovered) -> recovered?.json() }
        // 戻すまで端末に残していた前回の送信待ちは、今も入力欄か確認前の送信の復元元（[draftSources]）なら、今の下書きと送信待ちへ
        // 移す。入力欄を空にして書き直したなどで復元元でなくなったものは、送信待ちのまま残す（今の下書きと別の本文を、消さずに
        // 再起動後も戻せる）。
        val held = heldPendingSends.filterValues { channelOf(it) in plain }
        val sendSources = deferredPendingSends.values.mapNotNullTo(mutableSetOf()) { it.source }
        val moved = held.filter { (sendId, key) -> draftSources[key] == sendId || sendId in sendSources }
        val pendingRemovals = moved.keys.toSet()
        moved.values.forEach { key -> draftWrites[key] = draft(key).text }
        // 確認前に送った本文は、応答を待っているものも送れなかったものも（起動中に送った本文も含む）、元の ID の送信待ちとして
        // 同じ書き込みで書く（下書きを消したあとに終了しても、本文と送信 ID を失わない）。送れたら、送信の処理が消す。
        val pendingWrites = deferredPendingSends.filter { (_, deferred) ->
            channelOf(deferred.key) in plain && !deferred.written && persistable(deferred.key)
        }.mapValues { (_, deferred) -> deferred.record }
        // 以後の要求は、ここで書く送信待ちに頼る。要求の前に、端末へ書き終えたかを確かめる（[ScreenPlatform.flushInput]）。
        fun unchanged(key: String) = draftVersions[key]?.let { it == platform.draftVersion(key) } ?: true
        val owned = draftWrites.filterKeys(::unchanged)
        platform.writeConfirmed(owned, recoveredWrites.filterKeys(::unchanged), pendingWrites, pendingRemovals)
        owned.keys.forEach { draftVersions[it] = platform.draftVersion(it) }
        heldPendingSends.keys.removeAll(held.keys)
        pendingWrites.keys.forEach { deferredPendingSends[it]?.written = true }
        // 送れなかった送信待ちは、このあと要求を始めないので、ここで端末へ書き終えたかを確かめる（IO のスレッドで待つ）。
        if (pendingWrites.isNotEmpty()) flushInputLater()
    }

    /** 要求を伴わない書き込みを、端末へ書き終えたか確かめる（IO のスレッドで待つ。書けなければ確かめ直す）。 */
    private fun flushInputLater() {
        app.scope.launch { platform.flushInput() }
    }

    /**
     * 端末へ書けなかった入力の書き込みを、書き終えるまで間隔を空けて確かめ直す（5 秒から倍にして 60 秒まで）。同じ一覧の
     * 再同期は通知されないので、一覧の変化を待たない。書けたら止め、画面を閉じたら止める。
     */
    private val flushRetry: Job = app.scope.launch {
        platform.inputUnflushedState.collectLatest { unflushed ->
            if (!unflushed) return@collectLatest
            var wait = 5_000L
            while (true) {
                delay(wait)
                if (platform.flushInput()) break
                wait = (wait * 2).coerceAtMost(60_000L)
            }
        }
    }

    /**
     * 平文と確認する前のチャンネル（[confirmedPlainChannels] に無いもの）へ送った本文。確認するまでは端末に書かず、
     * 通常の平文チャンネルと確認したら、応答を待っているものも送れなかったものも送信待ちとして書く（アプリを閉じても戻せる）。
     * 確認後に送れなかったものは、その時点で書く（[persistDeferredSend]）。
     */
    private class DeferredPendingSend(val key: String, private val base: JsonObject) {
        var failed = false
        var written = false
        /** 登録済みスラッシュコマンドの API の要求を始めた（元の ID では実行を確かめられない）。 */
        var command = false
        /** この送信が入力欄から引き継いだ復元元（[draftSources]）。確認の書き込みで、この送信の送信待ちに置き換える。 */
        var source: String? = null
        val record: JsonObject get() = if (command) JsonObject(base + ("command" to JsonPrimitive(true))) else base
    }
    private val deferredPendingSends = mutableMapOf<String, DeferredPendingSend>().apply {
        // 起動中に送った本文は、入力欄から消えている。平文と確認して下書きを消す書き込みで、送信待ちとして一緒に書く
        // （送信を始める前に終了しても、本文と元の ID を失わない）。送ったら消し、入力欄に戻したら除く。
        startupSends.forEach { send ->
            put(send.id, DeferredPendingSend(send.channelId, JsonObject(obj("key" to send.channelId, "text" to send.text,
                "created_at" to platform.now()) + RecoveredSend(send.id, send.text, emptyList(), emptySet()).attachments())).apply { failed = true })
        }
    }

    /** 送信に失敗して入力欄に戻した送信（入力欄 → 送信）。平文と確認したチャンネルでは、下書きと一緒に端末にも置く。 */
    // 値が null のものは、戻した送信を使った・下書きを消した印（端末の記録がまだ残っていても読まない）。
    private val recoveredSends = mutableMapOf<String, RecoveredSend?>().apply { putAll(startupRecoveredSends) }

    /** 入力欄に戻した送信を取り出す（メモリに無ければ端末から読む）。取り出したあとは使えない印を付ける。 */
    private fun takeRecoveredSend(key: String): RecoveredSend? {
        val saved = if (key in recoveredSends) recoveredSends[key] else platform.readRecoveredSend(key)?.let(RecoveredSend::from)
        recoveredSends[key] = null
        return saved
    }

    /**
     * 平文と確認する前に「下書きに戻す」を押した、前回の送信待ち（送信 ID → 入力欄）。戻した本文はメモリにだけ置き、
     * 端末の記録は、平文と確認して下書きへ移せるまで残す（確認前に終了しても本文を失わない）。DM・暗号化と分かったら消す。
     */
    private val heldPendingSends = mutableMapOf<String, String>()

    /**
     * 入力欄の本文の復元元（入力欄 → [heldPendingSends] の送信 ID）。再送に使う元の ID（[recoveredSends]）と違い、本文を
     * 編集しても残す（末尾に空白を足したコマンドも、同じコマンドとして実行される）。入力欄を空にしたとき、送信が引き継いだときに外す。
     * 送信は、要求の前（コマンド）か届いたあと（通常の投稿）に、復元元の送信待ちを消す（再起動後に戻して二重に送らせない）。
     */
    private val draftSources = mutableMapOf<String, String>()

    /**
     * 平文と確認する前に、端末に残る下書き（前回のアプリで書いたもの）に頼っている送信（入力欄 → 送信 ID）。入力欄から送った
     * 送信は、送るときにほかの送信が 1 つも無ければ、端末の下書きを引き継ぐ（届いたら消す・コマンドの要求の前に消す）。ほかの
     * 送信が残っている間に送った本文は引き継がない（先に送った本文の、端末に残る唯一の写しを消さない）。送信は、届いた・
     * 実行されたかを確かめられない（本文を戻せない）ときに外し、送れなかったあいだは残す。入力欄へ戻したら外す（入力欄が引き継ぐ）。
     */
    // 起動中に送った本文も、端末の下書きから送ったもの。届くか入力欄へ戻すまで残す（あとで入力欄から送った本文が届いても、
    // 戻した本文や、まだ送っている本文の端末の下書きを消さない）。
    private val diskDraftSends = mutableMapOf<String, MutableSet<String>>().apply {
        startupSends.forEach { getOrPut(it.channelId) { mutableSetOf() }.add(it.id) }
    }

    private fun releaseDiskDraft(key: String, id: String) {
        val sends = diskDraftSends[key] ?: return
        sends.remove(id)
        if (sends.isEmpty()) diskDraftSends.remove(key)
    }

    /** [id] が、[key] の入力欄に戻して端末に残している送信待ちなら、その ID。 */
    private fun heldSource(key: String, id: String?): String? = id?.takeIf { heldPendingSends[it] == key }

    private fun persistDeferredSend(id: String, deferred: DeferredPendingSend) {
        if (!deferred.failed || deferred.written || !persistable(deferred.key)) return
        platform.writePendingSend(id, deferred.record)
        deferred.written = true
    }

    /** 下書きを端末に保存しないチャンネル（暗号化を確認したチャンネルと DM）。暗号化は解除されないので、一度入れたら外さない。 */
    private val memoryOnlyDraftChannels = mutableSetOf<String>()

    private fun memoryOnlyDraft(key: String): Boolean =
        key.substringBefore(':').let { it in memoryOnlyDraftChannels || pendingDm(it) != null || app.isEncryptedChannel(it) }

    private val startupSendOrder = StartupSendOrder(startupSends)

    private fun startupDestination(send: StartupAction.Send): Row? {
        if (send.channelId in app.repo.channelsWithoutAccess.value) return null
        val member = currentJoinedChannels()?.contains(send.channelId) == true
        return syncedChannelRows.value?.firstOrNull { it.text("id") == send.channelId }
            ?.takeIf { it.channelPolicy(app.config.userId, app.canAdminister).canPost(member) }
    }

    suspend fun replaySend(send: StartupAction.Send) {
        try {
            // A cached channel can have changed its encryption setting since it was last opened.
            val channel = withTimeoutOrNull(10_000) {
                syncedChannelRows.filterNotNull().first()
                if (currentJoinedChannels() == null) app.repo.members.connectionRows.filterNotNull().first()
                snapshotFlow { platform.env.online }.first { it }
                startupDestination(send)
            }
            if (channel == null) {
                // 今の一覧で送信先を確認できなかった（DM かもしれない）。戻した本文は、確認できるまで端末に書かない。
                restoreUnsentMessage(send)
                return
            }
            // 送信先を確かめた同期済みの一覧で、平文かどうかを先に確定する（送信待ちとして端末に書くかを決める）。
            syncedChannelRows.value?.let(::confirmDraftChannels)
            // 確認の書き込み（起動中の本文を元の ID の送信待ちとして書き、下書きを消す）を端末へ書けなければ、送らずに本文を戻す
            // （送信 ID を残せないまま送って、届いたあとに終了すると、再起動後に下書きから別の ID で送り直せてしまう）。
            // DM・暗号化と分かったときは、何も端末に書いていないので確かめない。
            if (persistable(send.channelId) && !platform.flushInput()) {
                restoreUnsentMessage(send)
                return
            }
            // 保存の待機中に参加状態や投稿権限が失効することがある。
            val latest = startupDestination(send)
            if (latest == null) restoreUnsentMessage(send) else sendRestored(send, latest)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            restoreUnsentMessage(send)
        } finally {
            startupSendOrder.complete(send.channelId)
        }
    }

    /** 同期済みの一覧で確かめた送信先へ、起動中に送った本文を送る。 */
    internal suspend fun sendRestored(send: StartupAction.Send, channel: Row) {
        if (channel.indicatesEncryption()) app.rememberEncryptedChannel(send.channelId)
        val job = queueSend(send.channelId, send.channelId, channel.flag("is_nsfw"), restoredSend = send)
        if (job == null) restoreUnsentMessage(send) else job.join()
    }

    private fun restoreUnsentMessage(send: StartupAction.Send) {
        outgoing.removeAll { it.entry.id == send.id }
        val key = send.channelId
        val draft = draft(key)
        val text = listOf(draft.text, send.text).filter(String::isNotEmpty).joinToString("\n")
        // 戻した送信を起動中に送り直した本文（元の ID を持つ）は、本文だけを戻したなら元の ID も戻す（次の送り直しで二重にしない）。
        // 待っている間に書いた本文と合わせたときは、別の投稿として新しい ID で送る。
        val recovered = if (send.reusesId && text == send.text) RecoveredSend(send.id, send.text, emptyList(), emptySet()) else null
        val pending = deferredPendingSends.remove(send.id)?.written == true
        // 戻した本文は入力欄にある。端末の下書きは、入力欄が引き継ぎ直す（ほかの送信が残っていれば、それが終わるまで消さない）。
        releaseDiskDraft(key, send.id)
        if (pending && persistable(key)) {
            // 送信待ちとして書いていた本文は、下書きと元の ID へ 1 回の書き込みで移す。
            putDraft(key, draft.copy(text = text, selection = null), persist = false)
            recoveredSends[key] = recovered
            platform.movePendingSendToDraft(send.id, key, text, recovered?.json())
            draftVersions[key] = platform.draftVersion(key)
        } else {
            putDraft(key, draft.copy(text = text, selection = null))
            if (recovered != null) {
                recoveredSends[key] = recovered
                if (persistable(key)) platform.writeRecoveredSend(key, recovered.json())
            }
            if (pending) platform.removePendingSend(send.id)
        }
        app.toast = app.t("common.writeError")
    }

    private data class Outgoing(val destination: String, val entry: TimelineItem, val onConfirmed: (() -> Unit)? = null)
    private val outgoing = mutableStateListOf<Outgoing>().apply {
        addAll(startupSends.map { Outgoing(it.channelId, it.timelineItem(app.t("members.you"))) })
    }
    private val sendLocks = mutableMapOf<String, Mutex>()

    fun reconcileOutgoing(confirmed: List<Row>) {
        if (outgoing.isEmpty()) return
        val ids = confirmed.mapTo(mutableSetOf()) { it.text("id") }
        outgoing.filter { it.entry.id in ids }.forEach {
            outgoing.remove(it)
            unconfirmedSends.remove(it.entry.id)
            platform.removePendingSend(it.entry.id)
            it.onConfirmed?.invoke()
        }
    }

    /**
     * 前回のアプリで応答を受け取れないまま残った本文。サーバーが受け付けていたかを元の ID で確かめるまでは「送信中」と表示し、
     * 再送（「下書きに戻す」）はさせない。受け付けていれば消し、届いていなければ失敗した送信として戻す。
     */
    private var pendingSendsRestored = false
    private var waitingForSends: Job? = null
    private val unconfirmedSends = mutableMapOf<String, UnconfirmedSend>()

    /** 前回のアプリから引き継いだ、届いたかをまだ決めていない送信。`command` は登録済みスラッシュコマンドとして送ったもの。 */
    private data class UnconfirmedSend(val key: String, val text: String, val command: Boolean, val recovered: RecoveredSend)
    private var confirmingSends = false

    /**
     * 自分が参加しているチャンネル。`unavailable` を「届いていない」と決めてよいかの判定に使う。
     * 端末に保存した前回の参加情報や切断前の参加情報は使わず、今の接続で同期し終えたもの（`membershipSynced`）だけで決める。
     * 再接続すると `membershipSynced` は false に戻り、その接続で追いついて true になったときに保留中の元の ID を確かめ直す。
     */
    private var joinedChannelIds: Set<String> = emptySet()
    private var membershipSynced = false
    /** 参加情報が変わるたびに進める。照合の間に変わったら、その応答では決めずに確かめ直す。 */
    private var membershipVersion = 0
    private var reconfirmSends = false

    /**
     * チャンネル一覧が届いたあと・通信が戻ったとき・参加しているチャンネルが変わったとき・会話を開いたときに呼ぶ
     * （DM・暗号化チャンネルの本文は戻さずに消す）。
     */
    fun restorePendingSends(joined: Set<String>, membershipSynced: Boolean) {
        if (joined != joinedChannelIds || membershipSynced != this.membershipSynced) {
            joinedChannelIds = joined
            this.membershipSynced = membershipSynced
            membershipVersion++
            if (confirmingSends) reconfirmSends = true
        }
        if (!pendingSendsRestored) {
            pendingSendsRestored = true
            val skipped = mutableSetOf<String>()
            platform.readPendingSends().forEach { (id, saved) ->
                if (outgoing.any { it.entry.id == id }) return@forEach
                if (id in platform.sendingIds.value) skipped += id else restorePendingSend(id, saved)
            }
            // A recreated window cannot observe the original window's outgoing list.
            // Wait only for the sends skipped above and re-read records still on disk.
            if (skipped.isNotEmpty()) waitingForSends = app.scope.launch {
                while (skipped.isNotEmpty()) {
                    val active = platform.sendingIds.first { ids -> skipped.any { it !in ids } }
                    val completed = skipped - active
                    skipped.removeAll(completed)
                    for (id in completed) {
                        val saved = platform.readPendingSend(id) ?: continue
                        if (outgoing.none { it.entry.id == id }) restorePendingSend(id, saved)
                    }
                    if (confirmingSends) reconfirmSends = true else confirmPendingSends()
                }
            }
        }
        confirmPendingSends()
    }

    private fun restorePendingSend(id: String, saved: JsonObject) {
        val key = saved.text("key")
        val text = saved.text("text")
        if (key.isBlank() || text.isBlank() || memoryOnlyDraft(key)) {
            platform.removePendingSend(id)
            return
        }
        val authorId = app.config.userId
        val row = obj("id" to id, "user_id" to authorId, "content" to text, "created_at" to saved.text("created_at"))
        val entry = entries.entry(row, mapOf(authorId to obj("display_name" to app.t("members.you"))), emptyList(), allowPreview = false)
        unconfirmedSends[id] = UnconfirmedSend(key, text, command = saved.flag("command"), recovered = RecoveredSend.of(id, saved))
        outgoing.add(Outgoing(key, entry.copy(delivery = EntryDelivery.Sending, editable = false, canReact = false, canRepost = false)))
    }

    /** 元の ID でサーバーに届いたかを確かめる（`POST /api/messages/forwards/resolve`。100 件ずつ）。 */
    private fun confirmPendingSends() {
        if (confirmingSends || unconfirmedSends.isEmpty() || !platform.env.online) return
        confirmingSends = true
        reconfirmSends = false
        setConfirmRetry(null)
        app.scope.launch {
            var failed = false
            try {
                unconfirmedSends.keys.toList().chunked(100).forEach { ids ->
                    val version = membershipVersion
                    val statuses = resolvedSendStatuses(app.api.request("/api/messages/forwards/resolve", "POST",
                        obj("ids" to JsonArray(ids.map(::JsonPrimitive)))))
                    if (statuses == null) { failed = true; return@forEach }
                    // 照合の間に参加情報が変わったら、この応答では決めない（下で元の ID を確かめ直す）。
                    if (version != membershipVersion) { reconfirmSends = true; return@forEach }
                    // 応答が届いた時点の参加情報も読み直す。再接続や権限の変更で無効になった（画面の効果がまだ写していない）
                    // ときは、切断前の参加情報で「届いていない」と決めない。
                    val joinedNow = currentJoinedChannels()
                    ids.forEach { id -> settleRestoredSend(id, statuses[id], joinedNow) }
                }
            } catch (cancelled: CancellationException) { throw cancelled }
            catch (_: Exception) { failed = true }
            finally {
                confirmingSends = false
                // 確かめられなかった分は「送信中」のまま残す（再送はさせない）。通信が戻ったとき・会話を開いたときにも確かめ直すが、
                // オンラインのままサーバーが戻ったときのために、確かめ直すだけの操作を出す。
                if (failed) setConfirmRetry { confirmPendingSends() }
                else if (reconfirmSends) confirmPendingSends()
            }
        }
    }

    private fun setConfirmRetry(retry: (() -> Unit)?) {
        for (index in outgoing.indices) {
            val item = outgoing[index]
            if (item.entry.id in unconfirmedSends && item.entry.retryDelivery !== retry)
                outgoing[index] = item.copy(entry = item.entry.copy(retryDelivery = retry))
        }
    }

    private fun settleRestoredSend(id: String, status: String?, joinedNow: Set<String>?) {
        val (key, text, command, recovered) = unconfirmedSends[id] ?: return
        val member = restoredSendMember(key, membershipSynced, joinedChannelIds, joinedNow)
        when (restoredSendOutcome(status, member = member, command)) {
            RestoredSendOutcome.Delivered -> {
                unconfirmedSends.remove(id)
                outgoing.removeAll { it.entry.id == id }
                platform.removePendingSend(id)
            }
            RestoredSendOutcome.NotDelivered -> {
                unconfirmedSends.remove(id)
                val index = outgoing.indexOfFirst { it.entry.id == id }
                if (index < 0) { platform.removePendingSend(id); return }
                outgoing[index] = outgoing[index].copy(entry = outgoing[index].entry.copy(delivery = EntryDelivery.Failed,
                    retryDelivery = null,
                    recoverDraft = {
                        // 入力欄に本文か添付があるときは戻さない（別の投稿用の添付が、戻した本文に付かないように）。
                        if (draft(key).text.isNotEmpty() || !attachments[key]?.items.isNullOrEmpty()) {
                            app.toast = app.t("android.composer.sendDraftFirst")
                        } else {
                            outgoing.removeAll { it.entry.id == id }
                            recoverPendingSend(id, key, text, persisted = true, recovered)
                        }
                    }))
            }
            // 見えないチャンネル（外れている間）や応答に無い ID は決めずに残し、参加し直したときなどに確かめ直す。
            RestoredSendOutcome.Undetermined -> Unit
            // 実行されたかを確かめられないコマンド。再実行させないよう、本文は戻さずに「送信を確認できませんでした」で終える。
            RestoredSendOutcome.Unconfirmable -> {
                unconfirmedSends.remove(id)
                platform.removePendingSend(id)
                val index = outgoing.indexOfFirst { it.entry.id == id }
                if (index >= 0) outgoing[index] = outgoing[index].copy(entry = outgoing[index].entry.copy(
                    delivery = EntryDelivery.Failed, retryDelivery = null, recoverDraft = null))
            }
        }
    }

    fun outgoingFor(key: String): List<TimelineItem> = outgoing.filter { it.destination == key }.map { it.entry }

    /** 送信の受け付け後は画面から離れても、既存のアカウント別キューが結果の照合を続ける。 */
    fun sendConversation(target: zoo.domain.ConversationTarget, table: SyncedTable) {
        val id = target.channelId
        if (!platform.env.online || !navigation.visible || navigation.visitId != target.visitId ||
            navigation.channelId != id || navigation.thread != target.threadId || id in app.repo.channelsWithoutAccess.value) return
        val channel = app.repo.channels.connectionRows.value?.firstOrNull { it.text("id") == id } ?: return
        val member = currentJoinedChannels()?.contains(id) == true
        if (!channel.channelPolicy(app.config.userId, app.canAdminister).canPost(member)) return
        val root = target.threadId
        if (root != null && table.messageBatch.value.rows.any { it.text("id") == root && it.present("deleted_at") }) return
        queueSend(id, if (root == null) id else "$id:$root", channel.flag("is_nsfw"))
    }

    fun send(channelId: String, key: String, sensitiveChannel: Boolean) {
        queueSend(channelId, key, sensitiveChannel)
    }

    private fun queueSend(
        channelId: String, key: String, sensitiveChannel: Boolean, restoredSend: StartupAction.Send? = null,
    ): Job? {
        if (!platform.env.online) return null
        if (restoredSend == null && draftVersions[key]?.let { it != platform.draftVersion(key) } == true) {
            draft(key)
            return null
        }
        val files = if (restoredSend != null) null else attachments[key]
        val text = restoredSend?.text ?: draft(key).text
        if (files?.canSend(text) == false || (text.isBlank() && files?.items.isNullOrEmpty())) return null
        val sent = files?.items.orEmpty().toList()
        val uploaded = sent.map { requireNotNull(it.uploaded) }
        val parent = navigation.thread.takeIf { restoredSend == null }
        val encrypted = app.isEncryptedChannel(channelId)
        val attachmentIds = uploaded.map { it.text("id") }
        val sensitiveIds = sent.zip(uploaded).filter { (draft, _) -> draft.sensitive }.mapTo(mutableSetOf()) { (_, upload) -> upload.text("id") }
        // 入力欄に戻した送信を、本文・添付・センシティブ指定を変えずに送り直すときは、元の送信 ID を使う（サーバーは同じ ID の
        // 投稿を返すので、元の送信が届いていても二重にならない）。添付が違えば 409 になり、センシティブ指定はサーバーが照合しないので、
        // どちらかを変えたら新しい ID で送る。暗号文は送るたびに変わるので、暗号化チャンネルでは使わない。
        // 起動中に送った本文（restoredSend）も、前回戻した送信と同じ内容なら元の ID を引き継ぐ。
        // 使った記録はメモリでは消した印（null）にし、端末の記録は、平文と確認して下書きを消す（送信待ちへ移す）書き込みで一緒に消す。
        // 起動中に送った本文は、起動画面が送信を受け付けた時点で元の ID を持たせている（[StartupAction.Send.reusesId]）。
        val recovered = takeRecoveredSend(key)
            ?.takeIf { restoredSend == null && !encrypted && it.matches(text, attachmentIds, sensitiveIds) }?.id
        val id = when {
            restoredSend == null -> recovered ?: platform.uuid()
            // 暗号文は送るたびに変わるので、暗号化と分かったチャンネルでは元の ID を使わない。
            restoredSend.reusesId && encrypted -> platform.uuid()
            else -> restoredSend.id
        }
        // この送信の復元元（確認前に「下書きに戻す」で戻し、端末に残している前回の送信待ち。[draftSources]）。入力欄から引き継ぐ。
        // 新しく入力した本文（入力欄を空にしてから書いたもの）には復元元がない。
        val source = if (restoredSend != null) null
            else heldSource(key, draftSources.remove(key)) ?: heldSource(key, id)
        val createdAt = platform.now()
        val entry = entries.sending(app, id, text, createdAt, sent, sensitiveChannel, encrypted)
        val releaseSubmission = files?.takeIf { sent.isNotEmpty() }?.retainForSubmission()
        // 平文チャンネルの本文は、サーバーが受け付けるまで送信 ID ごとに端末へ残す（失敗のあとにアプリを閉じても戻せる）。
        // 起動中に送った本文（restoredSend）も、行き先を確認できたら残す（前回の送信待ちの読み込みは、送信中の ID を飛ばす）。
        // 平文と確認できていないチャンネル（復元中の下書きの保存を待っているもの）は、確認できるまで端末に書かない。
        val plainText = text.isNotBlank() && !memoryOnlyDraft(key)
        val persisted = plainText && persistable(key)
        val pendingRecord = JsonObject(obj("key" to key, "text" to text, "created_at" to createdAt) +
            RecoveredSend(id, text, attachmentIds, sensitiveIds).attachments())
        val deferred = if (plainText && !persisted) DeferredPendingSend(key, pendingRecord).also {
            it.source = source
            deferredPendingSends[id] = it
        } else null
        // 確認前に入力欄から送るときは、端末に残る下書きを引き継ぐ（ほかに頼っている送信が無ければ。[diskDraftSends]）。
        val reliesOnDiskDraft = deferred != null && restoredSend == null
        val sentVersion = draftVersions[key]
        val takesDiskDraft = reliesOnDiskDraft && diskDraftSends[key].isNullOrEmpty()
        fun ownsDiskDraft() = takesDiskDraft && sentVersion == platform.draftVersion(key)
        if (reliesOnDiskDraft) diskDraftSends.getOrPut(key) { mutableSetOf() }.add(id)
        // 起動中に送った本文は、起動画面での送信 ID で数えている。
        val diskDraftId = restoredSend?.id ?: id
        // 確認前に、端末の下書きに送信 ID を付けた（要求の前に、端末へ書き終えたかを確かめる）。
        var wroteRecoveredId = false
        fun forgetDeferred() { if (deferredPendingSends.remove(id)?.written == true) platform.removePendingSend(id) }
        val pending = Outgoing(key, entry)
        val reservedIndex = if (restoredSend == null) -1 else outgoing.indexOfFirst { it.entry.id == restoredSend.id }
        if (reservedIndex < 0) outgoing.add(pending) else outgoing[reservedIndex] = pending
        files?.items?.clear()
        // 要求が頼る端末の記録は、ここでメモリに書き（順番を保ち、入力欄もすぐ空にする）、要求の前に端末へ書き終えたかを確かめる
        // （[ScreenPlatform.flushInput]。UI のスレッドでは待たない）。書けなければ要求を始めず、送れなかった送信として本文を戻せる。
        if (restoredSend != null) {
            // 起動中に送った本文は、もう入力欄に無い（下書きは触らない）。行き先を確認できていれば、送信待ちとして端末に残す。
            if (persisted) platform.writePendingSend(id, pendingRecord)
        } else if (persisted) {
            // 下書きを消すのと送信待ちの本文を残すのは 1 回で書く（途中で終了しても本文を失わず、両方にも残らない）。
            putDraft(key, InputState(lastSend = id), persist = false)
            // 送信の順番を待つ間は、まだ何も送っていないので、通常の送信待ちとして残す（終了しても下書きに戻せる）。
            platform.moveDraftToPendingSend(key, id, pendingRecord, sentVersion)
            draftVersions[key] = platform.draftVersion(key)
        } else {
            putDraft(key, InputState(lastSend = id))
            // 確認前は本文を端末に書かないが、端末に残る下書きと同じ本文を送るなら、その下書きに送信 ID を付けておく（応答の前に
            // 終了しても、再起動後に変えずに送り直せば同じ ID で送るので、届いていても二重にならない）。新しい本文は書かない。
            if (ownsDiskDraft() && attachmentIds.isEmpty() && platform.readDraft(key) == text) {
                platform.writeRecoveredSend(key, RecoveredSend(id, text, emptyList(), emptySet()).json())
                wroteRecoveredId = true
            }
        }
        val lock = sendLocks.getOrPut(key) { Mutex() }
        platform.sendingIds.update { it + id }
        return app.scope.launch {
            var serverAccepted = false
            // 登録済みスラッシュコマンドの API を呼んだあと（404 で通常の投稿へ切り替えるまで）。ここで失敗すると、実行されたかが分からない。
            var commandRequested = false
            // 確認前のコマンドの要求の前に、端末から消した記録（実行前に断られたら書き戻す）。
            var cleared: ClearedDraft? = null
            // 応答を待つ間に暗号化と分かった（端末の本文を消した）チャンネルには、本文を書き戻さない。
            suspend fun unmarkCommand(): Boolean {
                commandRequested = false
                deferred?.command = false
                return !((persisted || deferred?.written == true) && !memoryOnlyDraft(key)) ||
                    platform.writePendingSendDurably(id, pendingRecord)
            }
            // コマンドが実行される前に断られた（4xx）・コマンドが無く通常の投稿へ切り替えた。要求の前に消した端末の記録を書き戻す
            // （送れなかったときに終了しても、本文を失わない）。確認を済ませた・DM や暗号化と分かったときは、確認の書き込みに任せる。
            // 書けたかを返す（通常の投稿へ切り替えるときは、書けなければ要求を始めない）。
            suspend fun commandNotRun(): Boolean {
                val unmarked = unmarkCommand()
                val restore = cleared ?: return unmarked
                cleared = null
                if (deferred?.written == true || persistable(key) || memoryOnlyDraft(key)) return unmarked
                restore.pendingSends.keys.forEach { heldPendingSends[it] = key }
                return platform.restoreClearedDraft(restore) && unmarked
            }
            try {
                suspend fun submit() {
                    // 要求が頼る端末の記録（送信待ち・送信 ID・確認の書き込み）を書き終えてから始める。
                    // DM・暗号化のチャンネルなど、端末に何も書いていない送信は、ほかの書き込みの失敗で止めない。順番を待つ間に
                    // DM・暗号化と分かったチャンネルも、記録は消したので（[purgeChannelDrafts]）、それには頼らない。
                    if (!memoryOnlyDraft(key) && (persisted || wroteRecoveredId || deferred?.written == true))
                        check(platform.flushInput()) { "The send could not be saved before the request" }
                    check(app.send(channelId, text, parent,
                        onParentResolved = { from, to -> if (navigation.thread == from) navigation.thread = to },
                        attachmentIds = uploaded.filter { it["encrypted"] == null }.map { it.text("id") },
                        sensitiveAttachmentIds = sent.zip(uploaded).filter { (draft, upload) -> draft.sensitive && upload["encrypted"] == null }
                            .map { (_, upload) -> upload.text("id") },
                        encryptedAttachments = uploaded.mapNotNull { it["encrypted"] as? JsonObject }, messageId = id, onAccepted = { serverAccepted = true },
                        // 登録済みスラッシュコマンドの要求を始める直前（認証ヘッダーを得たあと）に印を付ける。コマンドの API は元の ID を
                        // 使わないので、以後に応答を失ったものは、再起動後も元の ID では実行を確かめられない（二度実行させない）。
                        // 印を端末に書けなければ要求を始めない（送れなかった失敗として、本文を戻せる）。
                        onCommandRequest = {
                            // 確認前の送信は、確認の書き込みで印の付いた記録を書く。すでに書いていれば、ここで印を付ける。
                            deferred?.command = true
                            // まだ書いていない（平文と確認していない）ときは、本文を端末に書けないので、端末に残る元の下書きを
                            // 書き終えるまで待って消してから要求を始める（確認前に終了しても、再起動後に下書きから再実行させない）。
                            // 消せなければ要求を始めない（送れなかった失敗として、本文を戻せる）。
                            // このコマンドの復元元の送信待ち（「下書きに戻す」で戻したが、確認前なので端末に残している）も、同じ書き込みで
                            // 消す（コマンドの API は送信 ID を使わないので、残すと再起動後に戻して再実行できてしまう）。同じ入力欄の
                            // ほかの送信待ち（送り直して失敗した別の投稿など）は消さない。
                            if (deferred != null && !deferred.written) {
                                val held = setOfNotNull(heldSource(key, source))
                                val (removed, durable) = platform.clearDraftDurably(key, held, draft = ownsDiskDraft())
                                if (!durable) {
                                    // 書けなかった。メモリ上の値を戻す（あとの書き込みで、消したつもりの状態を端末に書かない）。待つ間に
                                    // DM・暗号化と分かって消したチャンネルには、平文を書き戻さない。平文と確認した（確認の書き込みが
                                    // 今の下書きと、この送信・復元元の送信待ちを書いた）ときも戻さない。消したあとに書かれた値と、
                                    // 確認が移した・消した復元元の送信待ちも戻さない（[ScreenPlatform.putCleared]）。
                                    if (!memoryOnlyDraft(key) && !persistable(key) && !deferred.written)
                                        platform.putCleared(removed, pendingSends = held.filterTo(mutableSetOf()) { heldPendingSends[it] == key })
                                    unmarkCommand()
                                    throw IllegalStateException("Draft could not be cleared before the command")
                                }
                                cleared = removed
                                heldPendingSends.keys.removeAll(held)
                            }
                            if ((persisted || deferred?.written == true) && !memoryOnlyDraft(key) &&
                                !platform.writePendingSendDurably(id, JsonObject(pendingRecord + ("command" to JsonPrimitive(true))))) {
                                // 書き込みに失敗しても、メモリ上の値には印が入っている。印のない記録に戻してから、要求を始めずに終える。
                                unmarkCommand()
                                throw IllegalStateException("Pending command could not be saved")
                            }
                            commandRequested = true
                        },
                        // サーバーが実行する前に断った（4xx）。印を外し、送れなかった送信として本文を戻せるようにする。
                        onCommandRejected = { commandNotRun() },
                        // コマンドが無く、通常の投稿として元の ID で送り直す。印を外し、以後は通常の投稿と同じく元の ID で確かめる。
                        onCommandFallback = { check(commandNotRun()) { "The draft could not be restored before the post" } }))
                }
                if (restoredSend != null) submit()
                else lock.withLock {
                    startupSendOrder.await(channelId)
                    submit()
                }
                if (persisted || heldPendingSends.remove(id) != null) platform.removePendingSend(id)
                // 確認前に送った入力欄の本文が届いた。確認前から端末に残る下書きと、復元元の送信待ちを消す（再起動後に未送信として
                // 戻さない）。確認を済ませていれば、確認の書き込みが今の下書きを書いているので触らない。
                if (deferred != null && !deferred.written && restoredSend == null) {
                    val consumed = setOfNotNull(heldSource(key, source))
                    heldPendingSends.keys.removeAll(consumed)
                    platform.clearSentDraft(key, consumed, draft = ownsDiskDraft())
                }
                forgetDeferred()
                releaseDiskDraft(key, diskDraftId)
                files?.release(sent)
                val index = outgoing.indexOf(pending)
                if (serverAccepted && index >= 0) outgoing[index] = pending.copy(entry = entry.copy(delivery = EntryDelivery.AwaitingSync))
                else outgoing.remove(pending)
                // 返信送信でサーバー側が自動参加・自動再Openするため、開いているスレッド詳細と一覧を同期する。
                if (parent != null) {
                    app.scope.launch {
                        try { loadThread(parent) }
                        catch (cancelled: CancellationException) { throw cancelled }
                        catch (_: Exception) { }
                        app.refreshJoinedThreads()
                    }
                }
            } catch (cancelled: CancellationException) { throw cancelled }
            catch (_: Exception) {
                val index = outgoing.indexOf(pending)
                if (index < 0 || commandRequested) {
                    forgetDeferred()
                    releaseDiskDraft(key, diskDraftId)
                } else deferred?.let {
                    // 送れなかった本文は、平文と確認できたら（確認済みなら今）送信待ちとして端末に残す。
                    it.failed = true
                    persistDeferredSend(id, it)
                }
                if (index < 0) files?.release(sent)
                // 実行されたかを確かめられないコマンド。二度実行させないよう、前回のアプリから戻したときと同じく本文は戻さない。
                else if (commandRequested) {
                    if (persisted) platform.removePendingSend(id)
                    outgoing[index] = pending.copy(onConfirmed = { files?.release(sent) },
                        entry = entry.copy(delivery = EntryDelivery.Failed, recoverDraft = null))
                }
                else outgoing[index] = pending.copy(onConfirmed = { files?.release(sent) }, entry = entry.copy(delivery = EntryDelivery.Failed,
                    recoverDraft = {
                        val current = draft(key).text
                        if (current.isNotEmpty() || !files?.items.isNullOrEmpty()) app.toast = app.t("android.composer.sendDraftFirst")
                        else {
                            recoverPendingSend(id, key, text, persisted || deferredPendingSends.remove(id)?.written == true,
                                RecoveredSend(id, text, attachmentIds, sensitiveIds))
                            // 復元元を引き継いだ送信を戻したら、入力欄の復元元も戻す（編集して送り直しても、元の送信待ちを消せる）。
                            heldSource(key, source)?.let { draftSources[key] = it }
                            // 端末の下書きに頼っていたら、入力欄が引き継ぎ直す（ほかに頼っている送信が無ければ、次の送信が引き継ぐ）。
                            releaseDiskDraft(key, diskDraftId)
                            files?.items?.addAll(sent)
                            outgoing.removeAll { it.entry.id == id }
                        }
                    }))
            } finally {
                releaseSubmission?.invoke()
                if (outgoing.none { it.destination == key && it.entry.delivery == EntryDelivery.Sending }) sendLocks.remove(key)
            }
        }.also { job -> job.invokeOnCompletion { platform.sendingIds.update { it - id } } }
    }

    fun close() {
        waitingForSends?.cancel()
        flushRetry.cancel()
        attachments.close()
    }
}
