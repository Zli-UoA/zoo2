package zoo.android

import androidx.compose.runtime.*
import zoo.android.ui.*

/** 同期済みの一覧は差し替えで届く。Main の remember / StateFlow で全行を比較しない。 */
class ListRef<out T>(val value: T) {
    override fun equals(other: Any?) = other is ListRef<*> && value === other.value
    override fun hashCode() = System.identityHashCode(value)
}

fun interface ListProjection<out T> {
    fun prepare(): T
}

class PreparedList<T>(val input: ListProjection<T>, val rows: T)
