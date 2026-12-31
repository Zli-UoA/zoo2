package zoo.android.phone

import android.telecom.*
import android.telecom.Connection.*
import android.os.Bundle

/** Telecom binds this service under BIND_TELECOM_CONNECTION_SERVICE; it never accepts credentials. */
class ZooConnectionService : ConnectionService() {
    override fun onCreateOutgoingConnection(account: PhoneAccountHandle?, request: ConnectionRequest): Connection = create(request, false)
    override fun onCreateIncomingConnection(account: PhoneAccountHandle?, request: ConnectionRequest): Connection = create(request, true)
    private fun create(request: ConnectionRequest, incoming: Boolean): Connection {
        val host = AndroidPhoneHost.current
        val extras = request.extras ?: Bundle.EMPTY
        val nested = extras.getBundle(TelecomManager.EXTRA_OUTGOING_CALL_EXTRAS) ?: extras
        if (host == null || !host.matches(nested.getString(PHONE_SESSION), nested.getString(PHONE_CALL))) return Connection.createFailedConnection(DisconnectCause(DisconnectCause.ERROR))
        return host.connection(incoming, request.address)
    }
    override fun onCreateOutgoingConnectionFailed(account: PhoneAccountHandle?, request: ConnectionRequest) { failed(request) }
    override fun onCreateIncomingConnectionFailed(account: PhoneAccountHandle?, request: ConnectionRequest) { failed(request) }
    private fun failed(request: ConnectionRequest) {
        val extras = request.extras ?: return
        val values = extras.getBundle(TelecomManager.EXTRA_OUTGOING_CALL_EXTRAS) ?: extras
        AndroidPhoneHost.current?.takeIf { it.matches(values.getString(PHONE_SESSION), values.getString(PHONE_CALL)) }?.failed()
    }
}
