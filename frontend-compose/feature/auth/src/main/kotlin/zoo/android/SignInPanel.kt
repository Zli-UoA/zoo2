package zoo.android

import android.content.ClipData
import android.content.Context
import android.widget.Toast
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.compose.runtime.saveable.listSaver
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.ClipEntry
import androidx.compose.ui.platform.LocalClipboard
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import zoo.android.ui.*
import zoo.mvi.Store

@Composable
private fun SignInControls(content: @Composable ColumnScope.() -> Unit) {
    Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp),
        horizontalAlignment = androidx.compose.ui.Alignment.CenterHorizontally, content = content)
}

@Composable
private fun LoginRetry(colors: AndroidColors, error: String, retry: (() -> Unit)?) {
    if (error.isNotEmpty()) Text(error, color = colors.foreground)
    if (retry != null) {
        TextAction(androidLabel("android.signIn.retryAutoLogin", "自動ログインを再試行"),
            colors, icon = UiIcon.Refresh, click = retry)
    }
}

@Composable
fun AutoLoginRetry(colors: AndroidColors, error: String, retry: () -> Unit) {
    SignInControls { LoginRetry(colors, error, retry) }
}

@Composable
fun ColumnScope.SignInPanel(
    colors: AndroidColors, login: Store<SignInState, SignInIntent>, form: SignInState,
    error: String, restoreDiagnostics: String, restoring: Boolean, retry: (() -> Unit)?,
    content: @Composable ColumnScope.(sessionActions: (@Composable () -> Unit)?) -> Unit,
) {
    val (server, issuer, client, resource) = form.connection
    val editing = form.editing
    val busy = form.busy
    val signInError = form.error
    val signInPortal = form.portal
    val diagnostics = form.diagnostics.ifBlank { restoreDiagnostics }
    val submit: () -> Unit = { login.dispatch(SignInIntent.Submit) }
    val loginRequired = !restoring && retry == null
    val sessionActions: (@Composable () -> Unit)? = if (restoring) null else {
        {
            SignInControls {
                if (busy) {
                    TextAction(androidLabel("common.cancel", "キャンセル"), colors, icon = UiIcon.Close, style = TextActionStyle.Plain) { login.dispatch(SignInIntent.Cancel) }
                } else {
                    LoginRetry(colors, signInError.ifBlank { error },
                        if (retry != null) ({ login.dispatch(SignInIntent.Retry) }) else null)
                    TextAction(
                        if (client.isBlank()) androidLabel("android.signIn.setUpConnection", "接続先を設定")
                        else if (signInPortal) androidLabel("android.signIn.tryAnyway", "それでも試す")
                        else androidLabel("auth.login", "ログイン"),
                        colors, icon = if (client.isBlank()) UiIcon.Settings else UiIcon.SignIn,
                        style = if (retry == null) TextActionStyle.Primary else TextActionStyle.Plain,
                    ) { submit() }
                    if (client.isNotBlank()) {
                        TextAction(androidLabel("android.signIn.connectionSettings", "接続先の設定"), colors, icon = UiIcon.Settings, style = TextActionStyle.Plain) { login.dispatch(SignInIntent.Edit(true)) }
                    }
                    if (diagnostics.isNotBlank()) {
                        TextAction(androidLabel("android.signIn.viewDiagnostics", "診断ログを見る"), colors, icon = UiIcon.Document, style = TextActionStyle.Plain) { login.dispatch(SignInIntent.Diagnostics(true)) }
                    }
                }
            }
        }
    }
    if (editing && !busy) {
        PageHeader(androidLabel("android.signIn.connectionSettings", "接続先の設定"), colors, onBack = { login.dispatch(SignInIntent.Edit(false)) })
        Column(Modifier.fillMaxSize().imePadding().verticalScroll(rememberScrollState()).padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp)) {
            LabeledField(androidLabel("android.signIn.serverUrl", "Zoo サーバー URL"), server, colors) { login.dispatch(SignInIntent.Change(SignInIntent.Field.Server, it)) }
            LabeledField("OIDC issuer", issuer, colors) { login.dispatch(SignInIntent.Change(SignInIntent.Field.Issuer, it)) }
            LabeledField(androidLabel("android.signIn.clientId", "Android 用 public client ID"), client, colors) { login.dispatch(SignInIntent.Change(SignInIntent.Field.Client, it)) }
            LabeledField("Resource / audience", resource, colors) { login.dispatch(SignInIntent.Change(SignInIntent.Field.Resource, it)) }
            (signInError.ifBlank { error }).takeIf(String::isNotEmpty)?.let { Text(it, color = colors.foreground) }
            if (diagnostics.isNotBlank()) TextAction(androidLabel("android.signIn.viewDiagnostics", "診断ログを見る"), colors, icon = UiIcon.Document,
                style = TextActionStyle.Plain) { login.dispatch(SignInIntent.Diagnostics(true)) }
            TextAction(if (signInPortal) androidLabel("android.signIn.tryAnyway", "それでも試す") else androidLabel("auth.login", "ログイン"), colors, icon = UiIcon.SignIn, enabled = client.isNotBlank() && !restoring, click = submit)
        }
    } else if (loginRequired) {
        LoginRequiredPage(colors) { sessionActions?.invoke() }
    } else {
        content(sessionActions)
    }

    if (form.showDiagnostics && diagnostics.isNotBlank()) {
        ZooDialog(
            colors,
            onDismissRequest = { login.dispatch(SignInIntent.Diagnostics(false)) },
            title = { Text(androidLabel("android.signIn.diagnosticsTitle", "ログインの診断ログ")) },
            text = {
                SelectionContainer {
                    Text(diagnostics, Modifier.heightIn(max = 280.dp).verticalScroll(rememberScrollState()))
                }
            },
            confirmButton = {
                DialogAction(androidLabel("e2ee.copy", "コピー"), UiIcon.Copy) {
                    login.dispatch(SignInIntent.Copy)
                }
            },
            dismissButton = { DialogAction(androidLabel("common.close", "閉じる"), UiIcon.Close) { login.dispatch(SignInIntent.Diagnostics(false)) } },
        )
    }
}

private fun wifiNeedsSignIn(context: Context): Boolean {
    val manager = context.getSystemService(ConnectivityManager::class.java) ?: return false
    val network = manager.activeNetwork ?: return false
    return manager.getNetworkCapabilities(network)
        ?.hasCapability(NetworkCapabilities.NET_CAPABILITY_CAPTIVE_PORTAL) == true
}

@Composable
fun rememberSignInStore(
    restoring: Boolean,
    diagnostics: String,
    retry: (() -> Unit)?,
    connect: suspend (LoginConnection, (LoginStage) -> Unit) -> Unit,
): Store<SignInState, SignInIntent> {
    val context = LocalContext.current
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    val clipboard = LocalClipboard.current
    val scope = rememberCoroutineScope()
    val currentConnect by rememberUpdatedState(connect)
    val currentRetry by rememberUpdatedState(retry)
    val currentDiagnostics by rememberUpdatedState(diagnostics)
    val interactive by rememberUpdatedState(!restoring)
    fun create(form: SignInState) = SignInStore(scope, form, object : SignInActions {
        override suspend fun load() = withContext(Dispatchers.IO) {
            val prefs = context.getSharedPreferences("connection", Context.MODE_PRIVATE)
            val default = LoginConnection.Default
            val server = prefs.getString("base", default.base).orEmpty()
            val issuer = prefs.getString("issuer", default.issuer).orEmpty()
            val resource = prefs.getString("resource", default.resource).orEmpty()
            val usesDefault = server.trim().trimEnd('/') == default.base &&
                issuer.trim().trimEnd('/') == default.issuer && resource.trim() == default.resource
            val client = prefs.getString("client", "").orEmpty().ifBlank { default.client.takeIf { usesDefault }.orEmpty() }
            LoginConnection(server, issuer, client, resource)
        }
        override suspend fun login(connection: LoginConnection, allowPortal: Boolean) =
            context.signIn(connection, allowPortal, currentConnect)
        override fun retry() { currentRetry?.invoke() }
        override suspend fun copy(diagnostics: String) {
            clipboard.setClipEntry(ClipEntry(ClipData.newPlainText("Zoo", diagnostics)))
            if (android.os.Build.VERSION.SDK_INT < 33) {
                Toast.makeText(context, context.appText("android.signIn.diagnosticsCopied"), Toast.LENGTH_SHORT).show()
            }
        }
    }, { interactive && lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED) }, { currentDiagnostics })

    val store = rememberSaveable(saver = listSaver<SignInStore, String>(
        save = { store ->
            val saved = store.state.value
            with(saved.connection) {
                listOf(base, issuer, client, resource, saved.editing.toString(), saved.error,
                    saved.portal.toString(), saved.diagnostics, saved.showDiagnostics.toString(), saved.loaded.toString())
            }
        },
        restore = { values ->
            create(SignInState(LoginConnection(values[0], values[1], values[2], values[3]), values[4].toBoolean(),
                values[5], values[6].toBoolean(), values[7], values[8].toBoolean(), loaded = values[9].toBoolean()))
        },
    )) { create(SignInState()) }
    DisposableEffect(store) { onDispose { store.close() } }
    DisposableEffect(store, lifecycle) {
        val observer = LifecycleEventObserver { source, _ ->
            store.dispatch(SignInIntent.Visibility(source.lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)))
        }
        lifecycle.addObserver(observer)
        onDispose { lifecycle.removeObserver(observer) }
    }
    return store
}

private suspend fun Context.signIn(
    form: LoginConnection, allowPortal: Boolean,
    connect: suspend (LoginConnection, (LoginStage) -> Unit) -> Unit,
): SignInProblem? {
    val stages = mutableListOf(LoginStage.Network)
    return try {
        if (wifiNeedsSignIn(this) && !allowPortal) {
            throw LoginFailure(wifiSignInMessage) { it.t("android.login.wifiSignIn") }
        }
        stages.add(LoginStage.Configuration)
        val connection = LoginConnection(form.base.trim().trimEnd('/'), form.issuer.trim(), form.client.trim(), form.resource.trim())
        connection.validate()
        withContext(Dispatchers.IO) {
            getSharedPreferences("connection", Context.MODE_PRIVATE).edit()
                .putString("base", connection.base).putString("issuer", connection.issuer)
                .putString("client", connection.client).putString("resource", connection.resource).apply()
        }
        connect(connection) { stages.add(it) }
        null
    } catch (cancelled: CancellationException) {
        throw cancelled
    } catch (failure: Exception) {
        val text = loginText()
        val shown = loginErrorText(failure, text)
        val portal = wifiNeedsSignIn(this)
        val diagnostic = loginDiagnosticLog(stages, failure)
        when {
            failure is ZooLoginApiFailure && failure.cause != null && portal ->
                SignInProblem(text.t("android.login.wifiSignIn"), true, diagnostic)
            shown != null -> SignInProblem(shown, failure is LoginFailure && failure.message == wifiSignInMessage, diagnostic)
            else -> SignInProblem(loginNetworkText(failure, portal, text) ?: text.t("android.login.failedGeneric"),
                portal, diagnostic)
        }
    }
}
