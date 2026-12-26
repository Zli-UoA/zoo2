package zoo.android

import android.app.Notification
import android.app.NotificationManager
import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.Rect
import androidx.compose.ui.graphics.asAndroidBitmap
import kotlin.math.roundToInt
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

internal fun Notification.Builder.reactionIcon(row: Row, key: String) = apply {
    val bitmap = reactionBitmap(reactionLabel(key))
    setLargeIcon(bitmap)
    setContentTitle(notificationTitle(row, if (bitmap == null) key else ""))
}

internal fun String.isCustomReaction() = startsWith(':') || startsWith("apub:")

// Never fetch an image on delivery. Keep the shortcode if the catalog or image is absent.
internal suspend fun applyCachedReaction(
    context: Context, base: String, user: String, tag: String, key: String, session: Session? = null,
) {
    val bitmap = try {
        withContext(Dispatchers.IO) {
            val directory = accountCacheDirectory(context, base, user)
            val catalog = if (key.startsWith("apub:")) emptyList() else
                session?.workspaceEmojis?.takeIf { it.isNotEmpty() } ?: run {
                    val saved = AccountCache(directory).read("emoji-catalog:v1:$base:$user") ?: return@withContext null
                    json.parseToJsonElement(saved).objectOrEmpty().array("emojis").rows()
                }
            val url = timelineReactionEmoji(base, key, workspaceEmojiImages(base, catalog)).second ?: return@withContext null
            session?.cachedImageBitmap(url)?.asAndroidBitmap()?.let { bitmap ->
                val longEdge = maxOf(bitmap.width, bitmap.height)
                if (longEdge <= 128) return@withContext bitmap
                val scale = 128f / longEdge
                val width = (bitmap.width * scale).roundToInt().coerceAtLeast(1)
                val height = (bitmap.height * scale).roundToInt().coerceAtLeast(1)
                return@withContext Bitmap.createScaledBitmap(bitmap, width, height, true)
            }
            val source = normalizedImageSource(base, url)?.toString() ?: return@withContext null
            AndroidImageCache.readPublicImage(accountImageDirectory(context, base, user),
                maxBytes = readImageCacheSize(context, directory.name) * BytesPerMiB,
                legacyDirectory = directory.resolve("images"), source = source, limit = 4 * 1024 * 1024,
            )?.let { decodeOrientedBitmap(it, maxEdge = 128) }
        }
    } catch (e: CancellationException) { throw e }
    catch (_: Exception) { null } ?: return

    // A tap, logout or a more precise FCM event may have superseded this lookup.
    synchronized(PushBinding.lock) {
        val manager = context.getSystemService(NotificationManager::class.java)
        val current = manager.activeNotifications.firstOrNull { it.tag == tag && it.id == 0 }?.notification ?: return
        if (current.extras.getString(REACTION_LABEL) != key) return
        val title = current.extras.getCharSequence(Notification.EXTRA_TITLE)?.toString() ?: return
        val updated = Notification.Builder.recoverBuilder(context, current)
            .setContentTitle(title.removePrefix("${reactionLabel(key)}  "))
            .setLargeIcon(bitmap).setOnlyAlertOnce(true).build()
        try { manager.notify(tag, 0, updated) } catch (_: SecurityException) { }
    }
}
