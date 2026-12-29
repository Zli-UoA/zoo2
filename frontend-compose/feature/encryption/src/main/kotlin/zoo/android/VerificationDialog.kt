package zoo.android

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.clipRect
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.DialogProperties
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.coroutines.CoroutineScope
import zoo.Session
import zoo.android.ui.*
import zoo.crypto.PeerVerification
import zoo.crypto.SasEntry
import zoo.crypto.SasErrorCode
import zoo.crypto.SasSaveState
import zoo.crypto.ffi.SasPhase
import zoo.crypto.ffi.VerificationMethod
import zoo.sasEmojiItems
import zoo.text
import zoo.author

/** 中止の理由の文（Web の `e2ee.sas.cancelled.*`）。 */
internal fun cancelledKey(code: String, byUs: Boolean): String = when (code) {
    "m.user" -> if (byUs) "e2ee.sas.cancelled.user" else "e2ee.sas.cancelled.userByThem"
    "m.timeout" -> "e2ee.sas.cancelled.timeout"
    "m.mismatched_sas" -> "e2ee.sas.cancelled.mismatchedSas"
    "m.key_mismatch" -> "e2ee.sas.cancelled.keyMismatch"
    "m.accepted" -> "e2ee.sas.cancelled.accepted"
    "m.unknown_method" -> "e2ee.sas.cancelled.unknownMethod"
    else -> "e2ee.sas.cancelled.other"
}

/**
 * 他のユーザーの検証（絵文字 SAS・QR。docs/e2ee.md の「絵文字 SAS 検証」「QR コードによる検証」）の画面。
 * 届いた要求も、自分から始めた検証も、アプリのどの画面にいても前面に出す（Web の `SasDialog`）。
 * 終わった検証は、閉じるまで結果を出す。
 */
@Composable
fun VerificationHost(session: Session, platform: ScreenPlatform, entry: SasEntry) {
    val controller = platform.e2ee?.sas ?: return
    val scope = rememberCoroutineScope()
    val users by session.repo.users.displayRows.collectAsState()
    val name = users.firstOrNull { it.text("id") == entry.view.theirUserId }?.let(::author)?.ifBlank { null }
        ?: entry.view.theirUserId
    AndroidShellColors(platform) { colors ->
        VerificationDialog(colors) {
            VerificationContent(entry, name, colors, session::t, controller, scope)
        }
    }
}

@Composable
fun VerificationDialog(colors: AndroidColors, content: @Composable () -> Unit) {
    // ダイアログの表示中は、Activity に届いた戻る操作でも背後の画面を閉じない。
    BackHandler {}
    ZooDialogSurface(
        colors,
        onDismissRequest = {},
        properties = DialogProperties(dismissOnBackPress = false, dismissOnClickOutside = false, usePlatformDefaultWidth = false),
        content = content,
    )
}

@Composable
private fun AndroidShellColors(platform: ScreenPlatform, content: @Composable (AndroidColors) -> Unit) {
    content(remember(platform.env.dark) { AndroidColors(platform.env.dark) })
}

@Composable
internal fun VerificationContent(
    entry: SasEntry,
    name: String,
    colors: AndroidColors,
    t: (String, Array<out Pair<String, String>>) -> String,
    controller: PeerVerification?,
    scope: CoroutineScope,
) {
    val view = entry.view
    val txn = view.transactionId
    fun tr(key: String) = t(key, arrayOf("name" to name, "section" to t("settings.security", emptyArray())))
    val store = rememberVerificationStore(entry, controller, scope)
    val state by store.state.collectChannelState()
    val scanning = state.scanning
    val camera = state.camera
    val otherCode = state.otherCode
    val enabled = !entry.busy && !state.running
    val dispatch = store::dispatch
    Column(
        Modifier.fillMaxWidth().padding(PopupDesign.inset)
            .verticalScroll(rememberScrollState()).testTag("verification-$txn"),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        @Composable fun title(key: String) = Text(tr(key), color = colors.foreground, fontSize = 18.sp, fontWeight = AndroidWeights.emphasis)
        @Composable fun body(text: String) = Text(text, color = colors.secondary, fontSize = 14.sp)
        @Composable fun cancel() = TextAction(tr("e2ee.sas.cancel"), colors, enabled, TextActionStyle.Neutral, icon = UiIcon.Close) {
            dispatch(VerificationIntent.Action.Cancel)
        }
        when (view.phase) {
            SasPhase.INCOMING -> {
                title("e2ee.sas.incomingTitle")
                body(tr("e2ee.sas.incomingDescription"))
                ConfirmationActions {
                    TextAction(tr("e2ee.sas.decline"), colors, enabled, TextActionStyle.Neutral, icon = UiIcon.Close) { dispatch(VerificationIntent.Action.Cancel) }
                    TextAction(tr("e2ee.sas.accept"), colors, enabled, icon = UiIcon.Check) { dispatch(VerificationIntent.Action.Accept) }
                }
            }
            SasPhase.REQUESTED -> {
                title("e2ee.sas.requestedTitle")
                body(tr("e2ee.sas.requestedDescription"))
                view.qrCode?.let { QrImage(it, tr("e2ee.qr.codeLabel")); body(tr("e2ee.qr.waitingForAccept")) }
                cancel()
            }
            SasPhase.CHOOSE_METHOD -> {
                title("e2ee.qr.title")
                val qr = view.qrCode
                if (scanning) {
                    body(tr("e2ee.qr.scanHint"))
                    if (otherCode) Text(tr("e2ee.qr.otherCode"), color = colors.foreground, fontSize = 14.sp)
                    when (camera) {
                        CameraState.DENIED -> body(tr("e2ee.qr.camera.denied"))
                        CameraState.NO_CAMERA -> body(tr("e2ee.qr.camera.noCamera"))
                        CameraState.FAILED -> body(tr("e2ee.qr.camera.failed"))
                        CameraState.STARTING, null -> body(tr("e2ee.qr.camera.starting"))
                        CameraState.RUNNING -> Unit
                    }
                    if (camera != CameraState.DENIED && camera != CameraState.NO_CAMERA && camera != CameraState.FAILED) {
                        QrScanner(tr("e2ee.qr.camera.label"), onCode = { bytes ->
                            if (store.state.value.running || !store.state.value.scanning) return@QrScanner false
                            val result = CompletableDeferred<Boolean>()
                            dispatch(VerificationIntent.Read(bytes.copyOf(), result))
                            result.await()
                        }, onState = { dispatch(VerificationIntent.Camera(it)) })
                    }
                    if (qr != null) TextAction(tr("e2ee.qr.showOwn"), colors, enabled, TextActionStyle.Neutral) { dispatch(VerificationIntent.ShowCode) }
                } else {
                    // Web と同じく、出せるときは自分の QR を先に出し、相手の QR を読み取る操作を添える。
                    if (qr != null) {
                        QrImage(qr, tr("e2ee.qr.codeLabel"))
                        body(tr("e2ee.qr.showHint"))
                    }
                    if (view.canScanQrCode) TextAction(tr("e2ee.qr.scan"), colors, enabled,
                        if (qr != null) TextActionStyle.Neutral else TextActionStyle.Primary, icon = UiIcon.Photo) { dispatch(VerificationIntent.Scan) }
                }
                if (view.canStartSas) TextAction(tr("e2ee.qr.useEmoji"), colors, enabled, TextActionStyle.Neutral, icon = UiIcon.Emoji) {
                    dispatch(VerificationIntent.Action.Emoji)
                }
                cancel()
            }
            SasPhase.QR_SCANNED -> {
                title("e2ee.qr.scannedTitle")
                body(tr("e2ee.qr.waitingForConfirm"))
                cancel()
            }
            SasPhase.QR_CONFIRM -> {
                title("e2ee.qr.confirmTitle")
                body(tr("e2ee.qr.confirmDescription"))
                ConfirmationActions {
                    TextAction(tr("e2ee.qr.confirmNo"), colors, enabled, TextActionStyle.Neutral, icon = UiIcon.Close) { dispatch(VerificationIntent.Action.Cancel) }
                    TextAction(tr("e2ee.qr.confirmYes"), colors, enabled, icon = UiIcon.Check) { dispatch(VerificationIntent.Action.ConfirmQr) }
                }
            }
            SasPhase.EXCHANGING -> {
                body(tr("e2ee.sas.exchanging"))
                cancel()
            }
            SasPhase.COMPARE -> {
                title("e2ee.sas.compareTitle")
                body(tr("e2ee.sas.compareDescription"))
                view.emoji?.let { EmojiRow(it, colors, tr("e2ee.sas.emojiList")) { key -> t(key, emptyArray()) } }
                ConfirmationActions {
                    TextAction(tr("e2ee.sas.mismatch"), colors, enabled, TextActionStyle.Neutral, icon = UiIcon.Close) { dispatch(VerificationIntent.Action.Mismatch) }
                    TextAction(tr("e2ee.sas.match"), colors, enabled, icon = UiIcon.Check) { dispatch(VerificationIntent.Action.Confirm) }
                }
            }
            SasPhase.CONFIRMED -> {
                body(tr("e2ee.sas.confirmed"))
                cancel()
            }
            SasPhase.DONE -> {
                title(if (view.method == VerificationMethod.QR_CODE) "e2ee.qr.verifiedTitle" else "e2ee.sas.savedTitle")
                when (entry.save) {
                    SasSaveState.SAVING -> body(tr("e2ee.sas.saving"))
                    SasSaveState.SAVED -> body(tr("e2ee.sas.savedDescription"))
                    SasSaveState.LOGIN -> {
                        body(tr("e2ee.qr.needsLogin"))
                        TextAction(tr("e2ee.qr.login"), colors, enabled, icon = UiIcon.SignIn) { dispatch(VerificationIntent.Action.RetrySave) }
                    }
                    SasSaveState.REAUTH, SasSaveState.FAILED -> {
                        body(tr(if (entry.save == SasSaveState.REAUTH) "e2ee.sas.reauth" else "e2ee.sas.saveFailed"))
                        TextAction(tr("e2ee.sas.retrySave"), colors, enabled, icon = UiIcon.Refresh) { dispatch(VerificationIntent.Action.RetrySave) }
                    }
                    SasSaveState.IDLE -> Unit
                }
                if (entry.save != SasSaveState.SAVING) {
                    TextAction(tr("e2ee.sas.close"), colors, enabled, TextActionStyle.Neutral) { dispatch(VerificationIntent.Action.Dismiss) }
                }
            }
            SasPhase.CANCELLED -> {
                title("e2ee.sas.cancelledTitle")
                view.cancel?.let { body(tr(cancelledKey(it.code, it.byUs))) }
                TextAction(tr("e2ee.sas.close"), colors, true, TextActionStyle.Neutral) { dispatch(VerificationIntent.Action.Dismiss) }
            }
        }
        entry.error?.let { error ->
            Text(tr(when (error) {
                SasErrorCode.NEEDS_UNLOCK -> "e2ee.sas.needsUnlock"
                SasErrorCode.SEND_FAILED -> "e2ee.sas.sendFailed"
                SasErrorCode.RECEIVE_FAILED -> "e2ee.sas.receiveFailed"
                SasErrorCode.FAILED -> "e2ee.sas.failed"
            }), color = colors.foreground, fontSize = 14.sp)
        }
    }
}

/** 検証の 7 つの絵文字と名前（Web の `SasEmojiList`）。 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun EmojiRow(indices: ByteArray, colors: AndroidColors, label: String, translate: (String) -> String) {
    val items = sasEmojiItems(indices, translate)
    FlowRow(
        Modifier.fillMaxWidth().semantics(mergeDescendants = true) { contentDescription = label },
        horizontalArrangement = Arrangement.spacedBy(12.dp, Alignment.CenterHorizontally),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        items.forEach { item ->
            Column(Modifier.widthIn(min = 64.dp), horizontalAlignment = Alignment.CenterHorizontally) {
                Text(item.emoji, fontSize = 32.sp)
                Text(item.label, color = colors.secondary, fontSize = 12.sp)
            }
        }
    }
}

/** 検証の QR（白地に黒。周りに 4 モジュールの余白）。 */
@Composable
internal fun QrImage(bytes: ByteArray, label: String) {
    // 別の取引でハッシュが衝突しても、前の QR を一瞬も表示しない。
    val modules by key(bytes) {
        produceState<List<BooleanArray>>(emptyList()) {
            value = withContext(Dispatchers.Default) { qrModules(bytes) }
        }
    }
    Canvas(Modifier.fillMaxWidth().aspectRatio(1f).background(Color.White)
        .semantics { contentDescription = label }) {
        // 四辺に 4 モジュールの余白（クワイエットゾーン）を、モジュールの大きさから取る。
        if (modules.isEmpty()) return@Canvas
        val quiet = 4
        val cell = size.minDimension / (modules.size + quiet * 2)
        // セルの継ぎ目を埋めるために少し大きく描くので、QR の本体の範囲で切り、余白を削らない。
        val start = quiet * cell
        val end = (quiet + modules.size) * cell
        clipRect(start, start, end, end) {
            modules.forEachIndexed { y, row ->
                row.forEachIndexed { x, dark ->
                    if (dark) drawRect(Color.Black, Offset((x + quiet) * cell, (y + quiet) * cell), Size(cell + 0.5f, cell + 0.5f))
                }
            }
        }
    }
}
