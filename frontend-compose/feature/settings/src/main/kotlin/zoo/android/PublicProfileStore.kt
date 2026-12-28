package zoo.android

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import zoo.DisplayOrigin
import zoo.codePointCount
import zoo.mvi.StateMachine
import zoo.mvi.Store
import zoo.mvi.Transition

internal typealias PublicProfile = zoo.EditableProfile

internal interface PublicProfileAccess {
    suspend fun read(online: Boolean, restore: Boolean, denied: () -> Unit, publish: (PublicProfile, DisplayOrigin) -> Unit)
    suspend fun save(name: String, summary: String): PublicProfile
}

internal data class ProfileEditor(
    val name: String = "",
    val summary: String = "",
    val profile: PublicProfile? = null,
    val verified: Boolean = false,
    val failed: Boolean = false,
    val saving: Boolean = false,
    val saved: Boolean = false,
    val attempt: Int = 0,
    val nameEdited: Boolean = false,
    val summaryEdited: Boolean = false,
) {
    val canSave: Boolean get() {
        val trimmed = name.trim()
        return verified && profile != null && !saving && trimmed.codePointCount() <= 100 && trimmed.none { it.isISOControl() } &&
            summary.codePointCount() <= 1000 && '\u0000' !in summary
    }
}

internal sealed interface ProfileEdit {
    data class Name(val value: String) : ProfileEdit
    data class Summary(val value: String) : ProfileEdit
    data object Retry : ProfileEdit
    data object Save : ProfileEdit
}

/** 一つの訪問だけの編集欄。GET は画面に従い、受け付けた PUT はアカウント側で完了させる。 */
internal class PublicProfileStore(
    owner: CoroutineScope,
    account: CoroutineScope,
    private val access: PublicProfileAccess,
) : Store<ProfileEditor, ProfileEdit> {
    private sealed interface Event {
        data class Edit(val change: ProfileEdit) : Event
        data class Reading(val attempt: Int) : Event
        data class Loaded(val attempt: Int, val profile: PublicProfile, val origin: DisplayOrigin) : Event
        data class Failed(val attempt: Int, val denied: Boolean) : Event
        data class Written(val sent: Write, val profile: PublicProfile?) : Event
    }

    private data class Write(val name: String, val summary: String)

    private val machine = StateMachine<ProfileEditor, ProfileEditor, Event, Write>(
        owner, ProfileEditor(), { it }, ::reduce,
    ) { sent, publish ->
        account.launch {
            val result = profileResult { access.save(sent.name, sent.summary) }
            ensureActive()
            publish(Event.Written(sent, result))
        }
    }
    override val state = machine.state
    override fun dispatch(intent: ProfileEdit) = machine.dispatch(Event.Edit(intent))
    override fun close() = machine.close()

    suspend fun read(attempt: Int, online: Boolean = true) {
        val before = state.value
        if (before.attempt != attempt || before.saving) return
        machine.dispatch(Event.Reading(attempt))
        try {
            access.read(online, restore = before.profile == null, denied = {
                machine.dispatch(Event.Failed(attempt, denied = true))
            }) { profile, origin ->
                machine.dispatch(Event.Loaded(attempt, profile, origin))
            }
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            currentCoroutineContext().ensureActive()
            machine.dispatch(Event.Failed(attempt, denied = false))
        }
    }

    private suspend fun profileResult(request: suspend () -> PublicProfile) = try {
        request()
    } catch (cancelled: CancellationException) {
        throw cancelled
    } catch (_: Exception) {
        null
    }

    private fun reduce(model: ProfileEditor, event: Event): Transition<ProfileEditor, Write> {
        val next = when (event) {
            is Event.Edit -> when (val edit = event.change) {
                is ProfileEdit.Name -> model.copy(name = edit.value, nameEdited = true, saved = false)
                is ProfileEdit.Summary -> model.copy(summary = edit.value, summaryEdited = true, saved = false)
                ProfileEdit.Retry -> if (model.profile == null && model.failed)
                    model.copy(failed = false, attempt = model.attempt + 1) else model
                ProfileEdit.Save -> if (model.canSave) {
                    return Transition(model.copy(saving = true, failed = false), Write(model.name, model.summary))
                } else model
            }
            is Event.Reading -> if (event.attempt == model.attempt) model.copy(failed = false, verified = false) else model
            is Event.Failed -> when {
                event.attempt != model.attempt -> model
                event.denied -> ProfileEditor(attempt = event.attempt, failed = true)
                else -> model.copy(failed = model.profile == null)
            }
            is Event.Loaded -> when {
                event.attempt != model.attempt || model.saving -> model
                else -> model.copy(
                    profile = event.profile, verified = event.origin == DisplayOrigin.Current, failed = false,
                    name = if (model.nameEdited) model.name else event.profile.name,
                    summary = if (model.summaryEdited) model.summary else event.profile.summary,
                )
            }
            is Event.Written -> if (event.profile == null) model.copy(saving = false, failed = true, saved = false)
            else {
                val sameName = model.name == event.sent.name
                val sameSummary = model.summary == event.sent.summary
                model.copy(
                    profile = event.profile, verified = true, saving = false, saved = sameName && sameSummary,
                    name = if (sameName) event.profile.name else model.name,
                    summary = if (sameSummary) event.profile.summary else model.summary,
                )
            }
        }
        return Transition(next)
    }
}
