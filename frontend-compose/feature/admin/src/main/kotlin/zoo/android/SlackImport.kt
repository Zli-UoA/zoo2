package zoo.android

import io.ktor.client.request.*
import io.ktor.http.*
import io.ktor.utils.io.*
import kotlinx.coroutines.*
import kotlinx.serialization.json.*
import zoo.*
import zoo.Row

internal data class Mapping(val name: String? = null, val target: String? = null, val archive: Boolean = false)

internal fun AdminWrite.Start.body(): Row {
    val visible = targets.all.mapTo(mutableSetOf()) { it.id }
    val privateIds = targets.privateChannels.mapTo(mutableSetOf()) { it.id }
    require(job.canMap && mappings.isNotEmpty() && mappings.keys.all(job.channels.map { it.id }.toSet()::contains))
    return obj("mappings" to JsonArray(job.channels.map { source ->
        val mapping = mappings[source.id] ?: Mapping()
        val id = source.id
        when {
            mapping.name != null -> {
                require(source.canCreate && mapping.name.isNotBlank() && mapping.target == null)
                obj("slack_channel_id" to id, "action" to "create", "name" to mapping.name,
                    "is_private" to source.isPrivate, "archive" to mapping.archive)
            }
            mapping.target != null -> {
                require(source.deleted == null && !source.hidden)
                require(when {
                    source.fixed != null -> source.fixed.id == mapping.target
                    source.isPrivate -> mapping.target in privateIds
                    else -> mapping.target in visible
                })
                obj("slack_channel_id" to id, "action" to "existing", "channel_id" to mapping.target)
            }
            else -> obj("slack_channel_id" to id, "action" to "skip")
        }
    }))
}
