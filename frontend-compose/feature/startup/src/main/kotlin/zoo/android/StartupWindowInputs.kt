package zoo.android

import androidx.lifecycle.ViewModel

/** Only unacknowledged input survives recreation, in this window's memory. Never place private drafts in a Bundle. */
class StartupWindowInputs : ViewModel() {
    private class Pending(val account: ShareAccount, val identity: PushIdentity, val inputs: StartupInputs)
    private var pending: Pending? = null

    fun retain(account: ShareAccount, identity: PushIdentity, inputs: StartupInputs) {
        pending = null
        if (inputs.consumed || identity.binding.isNullOrBlank() ||
            identity.server != account.server || identity.user != account.userId) return
        // Navigation callbacks belong to the old visit. Preserve only accepted sends and user input.
        pending = Pending(account, identity, inputs.copy(target = null, saved = null,
            pending = inputs.pending.filterIsInstance<StartupAction.Send>()))
    }

    // Compose may discard a composition. Acknowledge only after the new store was installed.
    fun forLogin(account: ShareAccount, identity: PushIdentity): StartupInputs =
        pending?.takeIf { it.account == account && it.identity == identity }?.inputs ?: StartupInputs()

    fun clearPending() { pending = null }
}
