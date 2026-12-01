package zoo.android

import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.saveable.listSaver
import kotlinx.serialization.json.JsonObject
import zoo.Row
import zoo.obj

/** Each entry owns its state; Back must not retain metadata from the page being left. */
internal class NavigationHistory(initialPath: String = "/home") {
    data class Entry(val path: String, val state: Row)

    companion object {
        val Saver = listSaver<NavigationHistory, String>(
            save = { history -> history.entries.map { it.path.substringBefore('?') }
                .filter { it in setOf("/", "/home", "/search", "/notifications", "/bubble", "/settings") } },
            restore = { paths -> NavigationHistory(paths.firstOrNull() ?: "/home").apply {
                paths.drop(1).forEach { navigate(it) }
            } },
        )
    }

    private val entries = mutableStateListOf(entry(initialPath, JsonObject(emptyMap()), 0))
    val current: Entry get() = entries.last()
    val canGoBack: Boolean get() = entries.size > 1
    var revision = 0L
        private set

    private fun entry(path: String, state: Row, index: Int) =
        Entry(path, JsonObject(state + obj("__TSR_index" to index)))

    fun navigate(path: String, state: Row = JsonObject(emptyMap())): Entry {
        if (path == current.path) return current
        revision++
        return entry(path, state, entries.size).also { entries.add(it) }
    }

    fun replace(path: String): Entry {
        if (path != current.path) revision++
        return entry(path, current.state, entries.lastIndex).also { entries[entries.lastIndex] = it }
    }

    fun reset(path: String = "/home") {
        entries[0] = entry(path, JsonObject(emptyMap()), 0)
        entries.removeRange(1, entries.size)
        revision++
    }

    fun back(): Entry? {
        if (entries.size == 1) return null
        entries.removeAt(entries.lastIndex)
        revision++
        return current
    }
}
