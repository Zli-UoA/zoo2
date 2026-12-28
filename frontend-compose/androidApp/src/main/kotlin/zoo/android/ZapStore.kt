package zoo.android

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import zoo.mvi.ScreenStore
import zoo.mvi.Store

internal data class ZapApp(
    val id: String, val name: String, val description: String = "", val version: String = "",
    val consented: Boolean = false, val scopes: List<String> = emptyList(), val origins: List<String> = emptyList(),
)

internal class ZapCatalogPage(val items: List<ZapApp>, val next: String?) {
    val isEmpty get() = items.isEmpty() && next == null

    fun updated(previous: ZapApp, current: ZapApp): ZapCatalogPage {
        if (previous.id != current.id) return this
        return ZapCatalogPage(items.map { if (it === previous) current else it }, next)
    }
}

internal class ZapDocument(
    val bundle: ZapWebBundle, val bridge: String, val webOrigin: String,
    val scopes: Set<String>, val origins: List<String>,
)

internal interface ZapSource {
    suspend fun catalog(cursor: String?, previous: ZapCatalogPage?): ZapCatalogPage
    suspend fun details(id: String): ZapApp
    suspend fun consent(app: ZapApp)
    suspend fun run(app: ZapApp, preview: String?): ZapDocument
}

internal sealed interface ZapRead {
    class Catalog(val cursor: String? = null) : ZapRead
    class Details(val id: String) : ZapRead
    class Run(val app: ZapApp) : ZapRead
}

internal data class ZapState(
    val visible: Boolean = false,
    val catalog: ZapCatalogPage? = null,
    val opened: ZapApp? = null,
    val document: ZapDocument? = null,
    val request: ZapRead? = null,
    val consenting: Boolean = false,
    val failed: Boolean = false,
    val catalogFailed: Boolean = false,
    val closed: Boolean = false,
) {
    val busy get() = consenting || request is ZapRead.Run
    fun requests() = setOfNotNull(request?.takeIf { visible && !closed })
}

internal sealed interface ZapIntent {
    class Visible(val show: Boolean) : ZapIntent
    class Open(val app: ZapApp) : ZapIntent
    class More(val cursor: String) : ZapIntent
    class Consent(val app: ZapApp) : ZapIntent
    class RuntimeFailed(val document: ZapDocument) : ZapIntent
    class Back(val app: ZapApp?, val force: Boolean = false) : ZapIntent
    data object Retry : ZapIntent
}

/**
 * 起動ごとにカタログと要求を持つ。読み取りは画面と一緒に停止する。
 * 同意の書き込みは一回だけ実行し、結果を同じ版にだけ反映する。
 */
internal class ZapStore(
    private val owner: CoroutineScope, private val source: ZapSource,
    private val launch: ZapLaunchLink?, private val dismiss: () -> Unit,
) : Store<ZapState, ZapIntent> {
    private var consent: Job? = null
    private val store = ScreenStore<ZapState, ZapIntent, ZapRead>(
        owner, ZapState(request = launch?.let { ZapRead.Details(it.appId) } ?: ZapRead.Catalog()),
        ZapState::requests, ::read, ::act,
    )
    override val state = store.state
    override fun dispatch(intent: ZapIntent) = store.dispatch(intent)
    override fun close() {
        store.close()
        consent?.cancel()
    }

    private suspend fun read(query: ZapRead) {
        val start = state.value
        val next = try {
            when (query) {
                is ZapRead.Catalog -> start.copy(catalog = source.catalog(query.cursor, start.catalog), request = null)
                is ZapRead.Details -> {
                    val preview = launch?.preview
                    val app = if (preview == null) source.details(query.id)
                        else ZapApp(query.id, "ZAP", version = preview, consented = true)
                    require(app.id == query.id)
                    start.copy(
                        catalog = start.opened?.let { start.catalog?.updated(it, app) } ?: start.catalog,
                        opened = app, request = if (app.consented) ZapRead.Run(app) else null,
                    )
                }
                is ZapRead.Run -> start.copy(document = source.run(query.app, launch?.preview), request = null)
            }
        } catch (cancelled: CancellationException) { throw cancelled }
        catch (_: Exception) {
            start.copy(request = null, catalogFailed = query is ZapRead.Catalog, failed = query !is ZapRead.Catalog)
        }
        currentCoroutineContext().ensureActive()
        if (state.value.request === query && state.value.visible) store.display(next)
    }

    private fun act(old: ZapState, intent: ZapIntent) {
        if (old.closed) return
        if (intent is ZapIntent.Visible) {
            if (old.visible != intent.show) store.display(old.copy(visible = intent.show))
            return
        }
        if (!old.visible) return
        when (intent) {
            is ZapIntent.Back -> {
                if (intent.app !== old.opened || old.busy && !intent.force) return
                consent?.cancel()
                if (launch != null || old.opened == null) {
                    store.display(old.copy(closed = true, request = null))
                    dismiss()
                } else store.display(ZapState(visible = true, catalog = old.catalog))
            }
            is ZapIntent.Open -> {
                if (old.opened != null || old.catalog?.items?.none { it === intent.app } != false) return
                val app = intent.app
                store.display(old.copy(opened = app, document = null, failed = false,
                    request = if (app.consented) ZapRead.Run(app) else ZapRead.Details(app.id)))
            }
            is ZapIntent.More -> if (old.opened == null && old.request == null && old.catalog?.next == intent.cursor) {
                store.display(old.copy(request = ZapRead.Catalog(intent.cursor), catalogFailed = false))
            }
            ZapIntent.Retry -> {
                if ((!old.failed && !old.catalogFailed) || old.request != null || old.busy) return
                val app = old.opened?.id ?: launch?.appId
                store.display(old.copy(failed = false, catalogFailed = false, document = null,
                    request = if (app == null) ZapRead.Catalog(old.catalog?.next) else ZapRead.Details(app)))
            }
            is ZapIntent.Consent -> {
                val app = intent.app
                if (old.opened !== app || app.consented || old.request != null || old.consenting || old.failed) return
                store.display(old.copy(consenting = true))
                consent = owner.launch {
                    val success = try { source.consent(app); true }
                    catch (cancelled: CancellationException) { throw cancelled }
                    catch (_: Exception) { false }
                    ensureActive()
                    val current = state.value
                    if (current.opened !== app || current.closed) return@launch
                    val granted = app.copy(consented = true)
                    store.display(if (success) current.copy(opened = granted, catalog = current.catalog?.updated(app, granted),
                        consenting = false, request = ZapRead.Run(granted))
                    else current.copy(consenting = false, failed = true))
                }
            }
            is ZapIntent.RuntimeFailed -> if (intent.document === old.document) {
                store.display(old.copy(document = null, failed = true))
            }
            is ZapIntent.Visible -> Unit
        }
    }
}
