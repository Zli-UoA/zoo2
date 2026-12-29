package zoo.android

import android.app.Notification
import android.app.NotificationManager
import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.Rect
import android.graphics.RectF
import android.os.Build
import android.util.TypedValue
import android.widget.RemoteViews
import androidx.compose.ui.graphics.asAndroidBitmap
import zoo.android.platform.notifications.R
import kotlinx.coroutines.*
import zoo.*

/** Render the whole emoji, including modifiers and joined sequences, as one glyph. */
internal fun reactionBitmap(label: String): Bitmap? {
    if (label.isBlank() || label.startsWith(':') || label.length > 64) return null
    val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply { textSize = 96f }
    if (!paint.hasGlyph(label)) return null
    val bounds = Rect()
    paint.getTextBounds(label, 0, label.length, bounds)
    if (bounds.isEmpty) return null
    val bitmap = Bitmap.createBitmap(128, 128, Bitmap.Config.ARGB_8888)
    Canvas(bitmap).apply {
        val scale = 112f / maxOf(bounds.width(), bounds.height())
        translate(width / 2f, height / 2f)
        scale(scale, scale)
        drawText(label, -bounds.exactCenterX(), -bounds.exactCenterY(), paint)
    }
    return bitmap
}

fun Notification.Builder.reactionIcon(context: Context, row: Row, key: String, body: CharSequence): Notification.Builder {
    val bitmap = reactionBitmap(reactionLabel(key))
    return reactionContent(context, notificationTitle(row, if (bitmap == null) key else ""), body, key, bitmap)
}

private fun Notification.Builder.reactionContent(
    context: Context, title: String, body: CharSequence, key: String, bitmap: Bitmap?,
) = apply {
    setContentTitle(title)
    // Android 16 の標準 Large Icon は展開すると見出しの横に残る。
    // アプリ名とアクションは OS に任せ、絵文字は縮小時も展開時も本文の横に置く。
    if (Build.VERSION.SDK_INT >= 31 && bitmap != null) {
        fun content(expanded: Boolean) = RemoteViews(context.packageName, R.layout.notification_reaction).apply {
            setTextViewText(R.id.reaction_title, title)
            setTextViewText(R.id.reaction_body, body)
            setInt(R.id.reaction_body, "setMaxLines", if (expanded) 5 else 1)
            // 縮小時に本文と同じ行にある開閉ボタンの幅を、展開時にも空ける。
            if (expanded) setViewLayoutMargin(R.id.reaction_image, RemoteViews.MARGIN_END, 40f, TypedValue.COMPLEX_UNIT_DIP)
            setImageViewBitmap(R.id.reaction_image, bitmap)
            setContentDescription(R.id.reaction_image, reactionLabel(key))
        }
        setLargeIcon(null as Bitmap?)
        setStyle(Notification.DecoratedCustomViewStyle())
        setCustomContentView(content(expanded = false))
        setCustomBigContentView(content(expanded = true))
    } else {
        // 復元した通知で画像を隠す場合も、以前の本文と絵文字を残さない。
        setCustomContentView(null)
        setCustomBigContentView(null)
        setStyle(Notification.BigTextStyle().bigText(body))
        setLargeIcon(bitmap)
    }
}

internal fun String.isCustomReaction() = startsWith(':') || startsWith("apub:")

// Android は Large Icon を中央で切り抜くため、余白を含む正方形に収める。
private fun customReactionIcon(source: Bitmap): Bitmap {
    val icon = Bitmap.createBitmap(128, 128, Bitmap.Config.ARGB_8888)
    val scale = 128f / maxOf(source.width, source.height)
    val drawWidth = maxOf(1f, source.width * scale)
    val drawHeight = maxOf(1f, source.height * scale)
    val left = (128f - drawWidth) / 2
    val top = (128f - drawHeight) / 2
    Canvas(icon).drawBitmap(source, null, RectF(left, top, 128f - left, 128f - top), Paint(Paint.FILTER_BITMAP_FLAG))
    return icon
}

// Never fetch an image on delivery. Keep the shortcode if the catalog or image is absent.
internal suspend fun applyCachedReaction(
    context: Context, base: String, user: String, tag: String, key: String, session: Session? = null,
) {
    val bitmap = try {
        withContext(Dispatchers.IO) {
            val directory = accountCacheDirectory(context, base, user)
            val owner = session?.takeIf { it.config.apiBaseUrl == base && it.config.userId == user }
            val images = when {
                key.startsWith("apub:") -> emptyMap()
                owner?.workspaceEmojiRestored == true -> owner.workspaceEmojiIndex
                else -> {
                    val saved = DisplayCache(context, ShareAccount(base, user)).read("emoji-catalog:v1:$base:$user") ?: return@withContext null
                    workspaceEmojiImages(base, json.parseToJsonElement(saved).objectOrEmpty().array("emojis").rows())
                }
            }
            val url = timelineReactionEmoji(base, key, images).second ?: return@withContext null
            owner?.cachedImageBitmap(url)?.asAndroidBitmap()?.let { return@withContext customReactionIcon(it) }
            val source = normalizedImageSource(base, url)?.toString() ?: return@withContext null
            AndroidImageCache.readPublicImage(accountImageDirectory(context, base, user),
                maxBytes = readImageCacheSize(context, directory.name) * BytesPerMiB,
                legacyDirectory = directory.resolve("images"), source = source, limit = 4 * 1024 * 1024,
            )?.let { customReactionIcon(decodeOrientedBitmap(it, maxEdge = 128)) }
        }
    } catch (e: CancellationException) { throw e }
    catch (_: Exception) { null } ?: return

    // A tap, logout or a more precise FCM event may have superseded this lookup.
    synchronized(PushBinding.lock) {
        val manager = context.getSystemService(NotificationManager::class.java)
        val current = manager.activeNotifications.firstOrNull { it.tag == tag && it.id == 0 }?.notification ?: return
        if (current.hasPushError() || current.extras.getString(REACTION_LABEL) != key) return
        val title = current.extras.getCharSequence(Notification.EXTRA_TITLE)?.toString() ?: return
        val updated = Notification.Builder.recoverBuilder(context, current)
            .reactionContent(context, title.removePrefix("${reactionLabel(key)}  "),
                current.extras.getCharSequence(Notification.EXTRA_TEXT) ?: "", key, bitmap)
            .setOnlyAlertOnce(true).build()
        try { manager.notify(tag, 0, updated) } catch (_: SecurityException) { }
    }
}
