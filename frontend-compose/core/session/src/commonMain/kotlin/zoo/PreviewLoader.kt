package zoo

import io.ktor.http.*
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateSetOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.snapshotFlow
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.flow.*
import kotlinx.coroutines.*
import kotlinx.serialization.json.*
import kotlin.time.TimeMark
import kotlin.time.TimeSource
import kotlin.time.Duration.Companion.minutes

fun publicUrl(raw: String): Url? {
    // 会話の行には、引用先やアイコンの URL がないことも多い。
    if (raw.length > LINK_DESTINATION_LIMIT ||
        (!raw.startsWith("http://", true) && !raw.startsWith("https://", true))) return null
    return try {
        Url(raw)
            .takeIf {
                it.protocol.name in listOf("http", "https") &&
                    it.host.isNotEmpty() &&
                    it.user == null &&
                    it.password == null
            }
            ?.let { url ->
                if (url.encodedPath.isEmpty()) URLBuilder(url).apply { encodedPath = "/" }.build()
                else url
            }
    } catch (_: Exception) {
        null
    }
}

fun publicUrlString(raw: String): String? = publicUrl(raw)?.toString()

/** [publicUrl] が受け付ける長さ。これより長い行き先は調べない。 */
private const val LINK_DESTINATION_LIMIT = 4096

/**
 * 本文の URL を、書いた順に返す。`[文字](URL)` は行き先だけ（文字に書いた URL は行き先ではない）で、行き先は
 * 本文のリンクと同じ規則（[linkDestinationEnd]）で切る。`?[文字](URL)` の URL は含めない。文字には、対になった
 * 角括弧を含められる（装飾の `$[…]` など）。
 */
private fun writtenUrls(text: String): List<String> {
    val urls = mutableListOf<String>()
    fun addBare(part: String) {
        var from = 0
        while (true) {
            val at = part.indexOf("http", from).takeIf { it >= 0 } ?: break
            val url = leadingUrl(part, at)
            if (url != null) urls.add(url)
            // URL の中に書いた URL は数えない。
            from = at + (url?.length ?: "http".length)
        }
    }
    val open = mutableListOf<Int>()
    var copied = 0
    var at = 0
    while (at < text.length) {
        when (text[at]) {
            '[' -> open.add(at)
            '\n' -> open.clear()
            ']' -> {
                val start = if (open.isEmpty()) null else open.removeAt(open.lastIndex)
                if (start != null && text.startsWith("](", at)) {
                    var left = LINK_DESTINATION_LIMIT
                    val end = linkDestinationEnd(text, at + 2) { left-- > 0 }
                    if (end != null) {
                        val silent = start > copied && text[start - 1] == '?'
                        addBare(text.substring(copied, if (silent) start - 1 else start))
                        if (!silent) urls.add(text.substring(at + 2, end))
                        copied = end + 1
                        at = end
                        open.clear()
                    }
                }
            }
        }
        at++
    }
    addBare(text.substring(copied))
    return urls
}

/** Only visible links create cards: code, plain and MFM silent links stay private. */
fun previewUrls(content: String, excludeUrl: String? = null): List<String> {
    val visible =
        content.replace(
            Regex(
                "```[\\s\\S]*?```|`[^`\\n]*`|<plain>[\\s\\S]*?</plain>|\\?\\[[^]\\n]*]\\([^\\s)]+\\)"
            ),
            " ",
        )
    return writtenUrls(visible)
        .asSequence()
        .mapNotNull { publicUrl(it)?.toString() }
        .distinct()
        .filter { it != publicUrl(excludeUrl.orEmpty())?.toString() }
        .take(3)
        .toList()
}

fun proxyImageUrl(endpoint: String, image: String): String? {
    if (publicUrl(image) == null) return null
    val relative = endpoint.startsWith('/') && !endpoint.startsWith("//")
    val target =
        publicUrl(if (relative) "https://same-origin.invalid$endpoint" else endpoint) ?: return null
    if (target.protocol.name != "https" && target.host !in listOf("localhost", "127.0.0.1"))
        return null
    val builder =
        URLBuilder(target).apply {
            parameters["url"] = image
            parameters.remove("preview")
            parameters.remove("static")
        }
    return if (relative) builder.buildString().removePrefix("https://same-origin.invalid")
    else builder.buildString()
}

data class PreviewPlayer(val url: String, val width: Int?, val height: Int?)

enum class PreviewPlayerProvider { YouTube, Vimeo, Generic }

data class PreviewPlayerUrl(val url: String, val provider: PreviewPlayerProvider)

private val dnsLabel = Regex("[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?")
private val privateSuffixes = setOf("localhost", "local", "internal", "invalid", "onion", "test", "example")
private val numericLabel = Regex("(?:[0-9]+|0x[0-9a-f]*)")
private val youtubeEmbed = Regex("/embed/[A-Za-z0-9_-]{11}/?")
private val vimeoEmbed = Regex("/video/[0-9]{1,20}/?")

/** Check the literal authority before either Ktor or WebView can normalize it differently. */
class EmbedPolicy(vararg servers: String) {
    private val zooHosts = servers.mapNotNull { publicUrl(it)?.host?.lowercase()?.trimEnd('.') }.toSet()

    fun externalHost(raw: String): String? {
        if (!raw.startsWith("https://", true) || raw.any { it <= ' ' || it == '\\' }) return null
        val end = raw.indexOfAny(charArrayOf('/', '?', '#'), 8).let { if (it < 0) raw.length else it }
        val host = raw.substring(8, end).removeSuffix(":443").lowercase()
        if (host.length !in 1..253 || host in zooHosts || host == "home.arpa" || host.endsWith(".home.arpa")) return null
        val labels = host.split('.')
        if (labels.size < 2 || labels.any { !dnsLabel.matches(it) }) return null
        // Chromium also interprets short, octal and hexadecimal forms as IPv4.
        val suffix = labels.last()
        if (numericLabel.matches(suffix) || suffix in privateSuffixes) return null
        return host
    }

    fun player(raw: String): PreviewPlayerUrl? {
        if (raw.length > LINK_DESTINATION_LIMIT) return null
        val host = externalHost(raw) ?: return null
        val url = publicUrl(raw)?.takeIf { it.host.equals(host, true) } ?: return null
        val provider = when {
            (host == "www.youtube.com" || host == "www.youtube-nocookie.com") &&
                youtubeEmbed.matches(url.encodedPath) -> PreviewPlayerProvider.YouTube
            host == "player.vimeo.com" && vimeoEmbed.matches(url.encodedPath) -> PreviewPlayerProvider.Vimeo
            else -> PreviewPlayerProvider.Generic
        }
        return PreviewPlayerUrl(url.toString(), provider)
    }
}

private fun Row.previewPlayer(policy: EmbedPolicy): PreviewPlayer? {
    val url = policy.player(text("url"))?.url ?: return null
    fun dimension(key: String) = text(key).toIntOrNull()?.takeIf { it in 1..4096 }
    return PreviewPlayer(url, dimension("width"), dimension("height"))
}

data class PreviewData(
    val title: String,
    val description: String,
    val image: String,
    val icon: String,
    val site: String,
    val player: PreviewPlayer? = null,
    val sourceService: String = "",
) {
    // 起動直後や機内では設定の取得前でも、このアカウントで保存したカードを表示できる。
    fun matches(service: String) = service.isBlank() || sourceService.isBlank() || sourceService == service
}

fun parsePreview(data: Row, url: String, policy: EmbedPolicy) =
    PreviewData(
        data.text("title").trim().ifEmpty { Url(url).host }.take(300),
        data.text("description").take(1000),
        data.text("thumbnail").takeIf { it.length <= 4096 }.orEmpty(),
        data.text("icon").takeIf { it.length <= 4096 }.orEmpty(),
        data.text("sitename").trim().ifEmpty { Url(url).host }.take(300),
        (data["player"] as? JsonObject)?.previewPlayer(policy),
    )

fun parseSavedPreview(raw: String, url: String, policy: EmbedPolicy): PreviewData? {
    val target = publicUrl(url) ?: return null
    return parseSavedPreview(json.parseToJsonElement(raw).jsonObject, target, policy)
}

private fun parseSavedPreview(data: Row, target: Url, policy: EmbedPolicy): PreviewData? =
    parsePreview(data, target.toString(), policy).takeIf { it.hasContentFor(target) }
        ?.copy(sourceService = data.text("sourceService"))

/** 公開設定は空、同じ配信元の絶対パス、または認証情報などを含まない HTTPS URL。 */
fun publicServiceEndpoint(contentType: String?, raw: String): String {
    require(contentType?.substringBefore(';')?.trim().equals("text/plain", ignoreCase = true))
    val value = raw.trim()
    require(value.none { it <= ' ' || it == '\\' || it == '?' || it == '#' })
    require(value.isEmpty() || value.startsWith('/') && !value.startsWith("//") ||
        publicUrl(value)?.protocol == URLProtocol.HTTPS)
    return value
}

class PreviewLoader(private val app: Session, private val clock: TimeSource = TimeSource.Monotonic) {
    val embedPolicy = EmbedPolicy(app.config.apiBaseUrl, app.config.assetsBaseUrl)
    private val cache = mutableStateMapOf<String, PreviewData>()
    private val order = linkedSetOf<String>()
    private val revoked = mutableStateSetOf<String>()
    private val disabled = mutableStateOf(false)
    private val uncheckedPlayers = mutableSetOf<String>()
    private val emptyResults = linkedMapOf<String, TimeMark>()

    fun cached(url: String, service: String = summalyEndpoint.value, startup: PreviewData? = null): PreviewData? {
        val normalized = if (url in cache) url else publicUrlString(url) ?: return null
        if (normalized in revoked || (service.isBlank() && disabled.value)) return null
        val card = cache[normalized] ?: startup
        return card?.takeIf { it.matches(service) }
    }

    private fun store(url: String, data: PreviewData, playerChecked: Boolean = true) {
        revoked.remove(url)
        order.remove(url)
        order.add(url)
        cache[url] = data
        if (playerChecked) uncheckedPlayers.remove(url) else uncheckedPlayers.add(url)
        while (order.size > 256) {
            val oldest = order.first()
            order.remove(oldest)
            cache.remove(oldest)
            uncheckedPlayers.remove(oldest)
        }
    }

    private data class Request(val key: String, val connection: Int?)
    private val requests = SharedReadRequests<Request, PreviewData?>(app.scope)
    private val writes = Mutex()
    private val previewRequests = Semaphore(2)
    val summalyEndpoint = runtimeEndpoint()

    /** 配信先は外部に URL を送る許可にもなるため、端末のカードから復元しない。 */
    private fun runtimeEndpoint(): StateFlow<String> {
        val fallback = app.config.summalyUrl
        val reads = SharedReadRequests<Int, String>(app.scope)
        var resolved: String? = null
        return channelFlow {
            resolved?.let { send(it); return@channelFlow }
            snapshotFlow { Triple(app.networkRevision, app.env.online, app.env.visible) }
                .collectLatest { (revision, online, visible) ->
                    if (!online || !visible || resolved != null) return@collectLatest
                    fun current() = revision == app.networkRevision && app.env.online && app.env.visible
                    suspend fun accept(value: String) {
                        resolved = value
                        disabled.value = value.isBlank()
                        send(value)
                    }
                    var wait = 2000L
                    while (current() && resolved == null) {
                        try {
                            DisplayRead {
                                reads.read(revision) {
                                    val url = endpoint(app.config.assetsBaseUrl, "/summaly-endpoint")
                                    val raw = app.platform.invoke("publicGet", obj("url" to url).toString())
                                    app.prepareDisplay {
                                        val value = json.parseToJsonElement(raw).jsonObject
                                        publicServiceEndpoint(value.text("contentType"), value.text("body"))
                                    }
                                }
                            }.collect(::current, onDenied = { accept("") }) { value, _ -> accept(value) }
                        } catch (cancelled: CancellationException) {
                            throw cancelled
                        } catch (_: Exception) {
                            if (resolved != null || !current()) break
                            delay(wait)
                            wait = (wait * 2).coerceAtMost(30000)
                        }
                    }
                }
        }.stateIn(app.scope, SharingStarted.WhileSubscribed(), fallback)
    }

    private fun rememberEmpty(key: String) {
        emptyResults.remove(key)
        emptyResults[key] = clock.markNow()
        if (emptyResults.size > 256) emptyResults.remove(emptyResults.keys.first())
    }

    suspend fun restore(service: String, url: String): PreviewData? {
        val restored = saved(service, url) ?: return null
        return if (service.isBlank()) restored else load(service, url)
    }

    /** Keep work for visible URLs across viewport changes and bound new network requests per viewport. */
    suspend fun loadVisible(service: String, viewports: Flow<List<String>>, limit: Int) = coroutineScope {
        val requests = mutableMapOf<String, Job>()
        val slot = Semaphore(1)
        val requestScope = this
        viewports.collectLatest { viewport ->
            val urls = viewport.mapNotNull(::publicUrlString).toSet()
            val entries = requests.iterator()
            while (entries.hasNext()) {
                val (url, job) = entries.next()
                if (url !in urls || job.isCompleted) {
                    job.cancel()
                    entries.remove()
                }
            }
            var remaining = limit - requests.size
            for (url in urls) {
                if (url in requests) continue
                val saved = saved(service, url)
                if (remaining <= 0 || (saved != null && url !in uncheckedPlayers)) continue
                if (emptyResults["$service\n$url"]?.elapsedNow()?.let { it < 5.minutes } == true) continue
                remaining--
                requests[url] = requestScope.launch { slot.withPermit { load(service, url) } }
            }
        }
    }

    /** Read a card without starting a network request, even if player metadata needs a refresh. */
    suspend fun saved(service: String, url: String): PreviewData? = load(service, url, diskOnly = true)

    suspend fun load(service: String, url: String): PreviewData? =
        if (service.isBlank()) saved(summalyEndpoint.value, url) else load(service, url, diskOnly = false)

    private suspend fun load(service: String, url: String, diskOnly: Boolean): PreviewData? {
        val target = publicUrl(url) ?: return null
        val normalized = target.toString()
        val existing = cached(normalized, service)
        if (existing != null && (diskOnly || normalized !in uncheckedPlayers)) return existing
        val key = if (diskOnly) "disk\n$service\n$normalized" else "$service\n$normalized"
        if (emptyResults[key]?.elapsedNow()?.let { it < 5.minutes } == true) return existing
        val connection = if (diskOnly) null else app.networkRevision
        return requests.read(Request(key, connection)) {
            if (connection == null) return@read restoreCard(service, target, key)
            // 保存済みのカードと再生情報がそろえば、同じ URL を Summaly へ送らない。
            val previous = saved(service, normalized)
            if (previous != null && normalized !in uncheckedPlayers) return@read previous
            fun current() = app.scope.isActive && app.env.online && app.env.visible && connection == app.networkRevision
            if (!current()) return@read previous
            val endpoint = publicUrl(
                if (service.startsWith('/') && !service.startsWith("//"))
                    endpoint(app.config.assetsBaseUrl, service)
                else service
            ) ?: return@read previous
            if (endpoint.protocol.name != "https" && endpoint.host !in listOf("localhost", "127.0.0.1"))
                return@read previous
            val path = URLBuilder(endpoint).apply { parameters["url"] = normalized }.buildString()
            var result = previous
            try {
                DisplayRead {
                    readCard(path, service, target, previous, ::current)
                }.collect(::current, onDenied = {
                    result = null
                    rememberEmpty(key)
                    revoked.add(normalized)
                    cache.remove(normalized)
                    order.remove(normalized)
                    uncheckedPlayers.remove(normalized)
                    persist(normalized, null)
                }) { response, _ ->
                    val card = response.card
                    result = card
                    if (card == null) rememberEmpty(key)
                    else {
                        emptyResults.remove(key)
                        emptyResults.remove("disk\n$service\n$normalized")
                        store(normalized, card)
                        persist(normalized, card.takeIf { response.reusable })
                    }
                }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                if (current()) rememberEmpty(key)
            }
            result
        }
    }

    private suspend fun restoreCard(service: String, target: Url, key: String): PreviewData? {
        val url = target.toString()
        if (url in revoked || (service.isBlank() && disabled.value)) return null
        val before = cache[url]
        try {
            val raw = app.platform.readLinkPreview(url)
            val (preview, checked) = app.prepareDisplay {
                val saved = raw?.let { json.parseToJsonElement(it).jsonObject }
                val card = saved?.let { parseSavedPreview(it, target, embedPolicy) }
                    ?.takeIf { it.matches(service) }
                    ?.let { if (it.sourceService.isEmpty()) it.copy(sourceService = service) else it }
                card to (saved?.flag("playerChecked") == true)
            }
            currentCoroutineContext().ensureActive()
            if (url in revoked || cache[url] !== before) return cached(url, service)
            if (preview == null) rememberEmpty(key)
            else store(url, preview, preview.player != null || checked)
            return preview
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            return null
        }
    }

    private class CardResponse(val card: PreviewData?, val reusable: Boolean)

    private suspend fun readCard(
        path: String, service: String, target: Url, previous: PreviewData?, current: () -> Boolean,
    ): CardResponse {
        var attempts = 0
        while (true) {
            attempts++
            try {
                val raw = previewRequests.withPermit {
                    check(current())
                    app.platform.invoke("publicGet", obj("url" to path).toString())
                }
                return app.prepareDisplay {
                    val response = json.parseToJsonElement(raw).jsonObject
                    val fresh = parsePreview(json.parseToJsonElement(response.text("body")).jsonObject,
                        target.toString(), embedPolicy)
                    // 古い形式のカードで再生先だけを補う場合は、既知の題名と画像を残す。
                    val card = (if (previous != null && !fresh.copy(player = null).hasContentFor(target)) {
                        previous.copy(player = fresh.player)
                    } else fresh.takeIf { it.hasContentFor(target) })?.copy(sourceService = service)
                    CardResponse(card, !response.flag("noStore"))
                }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Exception) {
                if (!current() || failure.deniesDisplayAccess || attempts >= 3) throw failure
                delay(250L * attempts)
            }
        }
    }

    private suspend fun persist(url: String, preview: PreviewData?) = withContext(NonCancellable) {
        try {
            writes.withLock {
                if (!app.scope.isActive) return@withLock
                if (preview == null) app.platform.removeLinkPreview(url)
                else {
                    val encoded = app.prepareDisplay {
                        obj("title" to preview.title, "description" to preview.description,
                            "thumbnail" to preview.image, "icon" to preview.icon, "sitename" to preview.site,
                            "playerChecked" to true, "sourceService" to preview.sourceService,
                            "player" to preview.player?.let {
                                obj("url" to it.url, "width" to it.width, "height" to it.height)
                            }).toString()
                    }
                    if (cache[url] === preview) app.platform.writeLinkPreview(url, encoded)
                }
            }
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            // 保存先の障害で表示中のカードを外さない。
        }
    }
}

internal fun PreviewData.hasContentFor(url: Url): Boolean =
    player != null || description.isNotBlank() || publicUrl(image) != null ||
        (title.isNotBlank() && !title.equals(url.host, ignoreCase = true) &&
            publicUrl(title)?.toString() != url.toString())
