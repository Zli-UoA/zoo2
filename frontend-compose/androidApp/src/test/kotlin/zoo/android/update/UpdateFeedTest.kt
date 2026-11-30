package zoo.android.update

import kotlin.test.*
import kotlinx.serialization.json.*

class UpdateFeedTest {
    private val commit = "a".repeat(40)

    private fun feed(vararg changes: Pair<String, JsonElement>): String =
        JsonObject(
                mapOf(
                    "channel" to JsonPrimitive("main"),
                    "packageName" to JsonPrimitive("works.zli.zoo"),
                    "versionCode" to JsonPrimitive(42),
                    "versionName" to JsonPrimitive("main.42-aaaaaaa"),
                    "url" to JsonPrimitive("${UPDATE_BASE}zoo-android-main-$commit.apk"),
                    "sha256" to JsonPrimitive("b".repeat(64)),
                    "size" to JsonPrimitive(100),
                ) + changes
            )
            .toString()

    @Test
    fun acceptsVersionedMainAsset() {
        val release = UpdateRelease.parse(feed())
        assertEquals(42L, release.versionCode)
        assertEquals(100L, release.size)
    }

    @Test
    fun selectsVersionedReleaseAndPreservesLegacyCompatibility() {
        val root = UPDATE_BASE.removeSuffix("android-main/")
        val tag = "android-main-v0000000043"
        val stem = "$root$tag/zoo-$tag"
        val abis = listOf("arm64-v8a", "armeabi-v7a", "x86_64")
        val variants = JsonObject(abis.associateWith { abi ->
            buildJsonObject {
                put("url", "$stem-$abi.apk")
                put("sha256", "c".repeat(64))
                put("size", 80)
            }
        })
        val current = buildJsonObject {
            put("versionCode", 43)
            put("versionName", "main.43-bbbbbbb")
            put("url", "$stem.apk")
            put("sha256", "b".repeat(64))
            put("size", 100)
            put("variants", variants)
        }
        val manifest = feed("release" to current)
        assertEquals(43L, UpdateRelease.parse(manifest, "arm64-v8a").versionCode)
        for (abi in abis) {
            val release = UpdateRelease.parse(manifest, abi)
            assertEquals("$stem-$abi.apk", release.url)
            assertEquals(80L, release.size)
        }
        assertEquals("$stem.apk", UpdateRelease.parse(manifest, "x86").url)
        assertEquals(UpdateRelease.parse(feed()), UpdateRelease.parse(feed(), "arm64-v8a"))

        val wrongTag = JsonObject(variants.getValue("arm64-v8a").jsonObject + ("url" to JsonPrimitive("$stem-arm64-v8a.apk".replace("0043", "0042"))))
        val wrongVariant = JsonObject(current + ("variants" to buildJsonObject { put("arm64-v8a", wrongTag) }))
        assertEquals("$stem.apk", UpdateRelease.parse(feed("release" to wrongVariant), "arm64-v8a").url)
        val wrongRelease = JsonObject(current + ("url" to JsonPrimitive("$stem.apk".replace("0043", "0042"))))
        assertFailsWith<IllegalArgumentException> {
            UpdateRelease.parse(feed("release" to wrongRelease), "arm64-v8a")
        }
    }

    @Test
    fun rejectsOtherOriginsChannelsAndPackages() {
        for (changes in
            listOf(
                "url" to
                    "http://github.com/Zli-UoA/zoo2/releases/download/android-main/zoo-android-main-$commit.apk",
                "url" to
                    "https://github.com.attacker.example/Zli-UoA/zoo2/releases/download/android-main/zoo-android-main-$commit.apk",
                "url" to
                    "https://user@github.com/Zli-UoA/zoo2/releases/download/android-main/zoo-android-main-$commit.apk",
                "url" to "${UPDATE_BASE}../other/zoo-android-main-$commit.apk",
                "url" to "${UPDATE_BASE}zoo-android-main-$commit.apk?token=x",
                "url" to "${UPDATE_BASE}latest.apk",
                "channel" to "stable",
                "packageName" to "another.app",
            )) assertFailsWith<IllegalArgumentException>(changes.toString()) {
            UpdateRelease.parse(feed(changes.first to JsonPrimitive(changes.second)))
        }
    }

    @Test
    fun rejectsInvalidDigestsVersionsAndSizes() {
        for (value in listOf(0L, -1L, Int.MAX_VALUE.toLong() + 1)) {
            assertFailsWith<IllegalArgumentException> {
                UpdateRelease.parse(feed("versionCode" to JsonPrimitive(value)))
            }
        }
        for (value in listOf(0L, -1L, MAX_APK_BYTES + 1)) {
            assertFailsWith<IllegalArgumentException> {
                UpdateRelease.parse(feed("size" to JsonPrimitive(value)))
            }
        }
        assertFailsWith<IllegalArgumentException> {
            UpdateRelease.parse(feed("sha256" to JsonPrimitive("wrong")))
        }
    }

    @Test
    fun onlyAcceptsExactPackageNewerVersionAndSameSigner() {
        requireMatchingApk(
            "works.zli.zoo",
            41,
            setOf("key"),
            "works.zli.zoo",
            42,
            setOf("key"),
            UpdateRelease.parse(feed()),
        )
        for (signers in listOf(emptySet(), setOf("other"), setOf("key", "other"))) {
            assertFailsWith<IllegalArgumentException> {
                requireMatchingApk(
                    "works.zli.zoo",
                    41,
                    setOf("key"),
                    "works.zli.zoo",
                    42,
                    signers,
                    UpdateRelease.parse(feed()),
                )
            }
        }
        assertFailsWith<IllegalArgumentException> {
            requireMatchingApk(
                "works.zli.zoo",
                41,
                emptySet(),
                "works.zli.zoo",
                42,
                emptySet(),
                UpdateRelease.parse(feed()),
            )
        }
        assertFailsWith<IllegalArgumentException> {
            requireMatchingApk(
                "works.zli.zoo",
                41,
                setOf("key"),
                "other",
                42,
                setOf("key"),
                UpdateRelease.parse(feed()),
            )
        }
        assertFailsWith<IllegalArgumentException> {
            requireMatchingApk(
                "works.zli.zoo",
                42,
                setOf("key"),
                "works.zli.zoo",
                42,
                setOf("key"),
                UpdateRelease.parse(feed()),
            )
        }
        assertFailsWith<IllegalArgumentException> {
            requireMatchingApk(
                "works.zli.zoo",
                41,
                setOf("key"),
                "works.zli.zoo",
                43,
                setOf("key"),
                UpdateRelease.parse(feed()),
            )
        }
    }
}
