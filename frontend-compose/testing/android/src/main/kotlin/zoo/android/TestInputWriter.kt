package zoo.android

import android.content.SharedPreferences
import kotlin.coroutines.CoroutineContext
import kotlinx.coroutines.withContext

class TestInputWriter : InputWriter() {
    var edits = 0
        private set
    var context: CoroutineContext? = null
    var flush: (() -> Boolean)? = null

    override fun edit(input: SharedPreferences): SharedPreferences.Editor {
        edits++
        return super.edit(input)
    }

    override suspend fun flush(input: SharedPreferences): Boolean {
        val dispatcher = context ?: return super.flush(input)
        return withContext(dispatcher) { flush?.invoke() ?: input.edit().commit() }
    }
}
