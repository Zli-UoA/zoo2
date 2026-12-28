package zoo.android

import java.util.UUID
import kotlinx.coroutines.*
import zoo.*

fun isCanonicalUuid(value: String): Boolean =
    runCatching { UUID.fromString(value).toString().equals(value, ignoreCase = true) }.getOrDefault(false)
