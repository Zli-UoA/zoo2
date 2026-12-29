package zoo.android

import androidx.lifecycle.ViewModel
import zoo.android.ui.AndroidUiAction
import zoo.android.ui.TopPage

/** Only unacknowledged input survives recreation, in this window's memory. Never place private drafts in a Bundle. */
class StartupWindowInputs : ViewModel() {
    private class Pending(val account: ShareAccount, val identity: PushIdentity, val inputs: StartupInputs, val composing: Boolean)
    private var pending: Pending? = null

    fun retain(account: ShareAccount, identity: PushIdentity, inputs: StartupInputs) {
        pending = null
        if (inputs.consumed || identity.binding.isNullOrBlank() ||
            identity.server != account.server || identity.user != account.userId) return
        // Navigation callbacks belong to the old visit. Preserve only accepted sends and user input.
        val composing = inputs.postDraft != null && inputs.pending.any {
            it is StartupAction.Screen && it.action == AndroidUiAction.ComposePost
        }
        pending = Pending(account, identity, inputs.copy(target = null, saved = null,
            pending = inputs.pending.filterIsInstance<StartupAction.Send>()), composing)
    }

    // Compose may discard a composition. Acknowledge only after the new store was installed.
    fun forLogin(account: ShareAccount, identity: PushIdentity, target: StartupInputTarget? = null): StartupInputs {
        val saved = pending?.takeIf { it.account == account && it.identity == identity } ?: return StartupInputs()
        if (!saved.composing || target?.page != TopPage.Home) return saved.inputs
        val composer = StartupAction.Screen(target.revision, AndroidUiAction.ComposePost)
        return saved.inputs.copy(pending = saved.inputs.pending + composer)
    }

    fun clearPending() { pending = null }
}
