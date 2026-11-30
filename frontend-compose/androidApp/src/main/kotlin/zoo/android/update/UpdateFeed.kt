package zoo.android.update

import android.os.Build
import io.ktor.client.*
import io.ktor.client.request.*
import io.ktor.client.statement.*
import io.ktor.utils.io.core.readText
import io.ktor.utils.io.readRemaining
import java.security.MessageDigest
import kotlinx.serialization.json.*

internal const val MAX_APK_BYTES = 200L * 1024 * 1024
private const val RELEASE_DOWNLOAD = "https://github.com/Zli-UoA/zoo2/releases/download/"
internal const val UPDATE_BASE = "${RELEASE_DOWNLOAD}android-main/"
internal const val UPDATE_FEED = "${UPDATE_BASE}update.json"

internal data class UpdateRelease(
    val versionCode: Long,
    val versionName: String,
    val url: String,
    val sha256: String,
    val size: Long,
) {
    companion object {
        fun parse(raw: String, preferredAbi: String? = null): UpdateRelease {
            val data = Json.parseToJsonElement(raw).jsonObject
            fun text(key: String) = data.getValue(key).jsonPrimitive.content
            require(text("channel") == "main" && text("packageName") == "works.zli.zoo") {
                "更新チャンネルが一致しません"
            }
            val published = data["release"]?.jsonObject
            val current = published ?: data
            val version = current.getValue("versionCode").jsonPrimitive.content.toLong()
            require(version in 1..Int.MAX_VALUE.toLong())
            val versionName = current.getValue("versionName").jsonPrimitive.content
            val url = current.getValue("url").jsonPrimitive.content
            val stem = if (published == null) {
                require(url.startsWith(UPDATE_BASE) &&
                    Regex("zoo-android-main-[a-f0-9]{40}\\.apk").matches(url.removePrefix(UPDATE_BASE))) {
                    "更新元が一致しません"
                }
                url.removeSuffix(".apk")
            } else {
                val tag = "android-main-v${version.toString().padStart(10, '0')}"
                "$RELEASE_DOWNLOAD$tag/zoo-$tag"
            }
            fun asset(fields: JsonObject, expectedUrl: String): UpdateRelease {
                require(fields.getValue("url").jsonPrimitive.content == expectedUrl)
                val sha = fields.getValue("sha256").jsonPrimitive.content
                require(Regex("[a-f0-9]{64}").matches(sha))
                val size = fields.getValue("size").jsonPrimitive.content.toLong()
                require(size in 1..MAX_APK_BYTES)
                return UpdateRelease(version, versionName, expectedUrl, sha, size)
            }

            val universal = asset(current, "$stem.apk")
            val variants = published?.get("variants") as? JsonObject
            if (preferredAbi != null && preferredAbi in setOf("arm64-v8a", "armeabi-v7a", "x86_64")) {
                val variant = variants?.get(preferredAbi) as? JsonObject
                if (variant != null) {
                    return runCatching { asset(variant, "$stem-$preferredAbi.apk") }.getOrDefault(universal)
                }
            }
            return universal
        }
    }
}

internal fun sha256(bytes: ByteArray): String =
    MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }

internal fun requireMatchingApk(
    expectedPackage: String,
    installedVersion: Long,
    installedSigners: Set<String>,
    archivePackage: String?,
    archiveVersion: Long,
    archiveSigners: Set<String>,
    release: UpdateRelease,
) {
    require(archivePackage == expectedPackage) { "別のアプリの APK です" }
    require(archiveVersion == release.versionCode && archiveVersion > installedVersion) {
        "APK のバージョンが一致しません"
    }
    require(installedSigners.isNotEmpty() && installedSigners == archiveSigners) {
        "署名鍵が一致しません。現在のアプリと同じ鍵で署名された更新が必要です"
    }
}

internal suspend fun fetchUpdateRelease(http: HttpClient): UpdateRelease {
    val raw =
        http.prepareGet(UPDATE_FEED).execute { response ->
            check(response.status.value == 200) {
                "更新情報を取得できません (HTTP ${response.status.value})"
            }
            response.bodyAsChannel().readRemaining(16_385).readText()
        }
    require(raw.toByteArray().size <= 16_384) { "更新情報が大きすぎます" }
    return UpdateRelease.parse(raw, Build.SUPPORTED_ABIS.firstOrNull())
}
