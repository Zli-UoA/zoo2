package zoo.android.phone

import kotlin.test.*
import kotlinx.coroutines.ExperimentalCoroutinesApi
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [28, 35])
@OptIn(ExperimentalCoroutinesApi::class)
class PhoneAssetTest {
    @Test fun phoneWebViewOnlyLoadsPackagedAudioEngineAssets() {
        val origin = PHONE_ORIGIN
        assertEquals("index.html", phoneAsset(origin, "$origin/__zoo_phone__/index.html"))
        assertEquals("engine.js", phoneAsset(origin, "$origin/__zoo_phone__/engine.js"))
        for (url in listOf(
            "https://zoo-phone.invalid.example/__zoo_phone__/engine.js",
            "$origin/api/users/me",
            "$origin/__zoo_phone__/engine.js?secret=x",
            "file:///engine.js",
        )) assertNull(phoneAsset(origin, url))
    }

    @Test fun phoneWebViewOnlyServesDownloadedDeepFilterPaths() {
        val origin = PHONE_ORIGIN
        assertEquals("denoise/dfn/manifest.json", phoneDeepFilterPath(origin, "$origin/__zoo_phone__/denoise/dfn/manifest.json"))
        for (url in listOf(
            "$origin/__zoo_phone__/denoise/dfn/../../engine.js",
            "$origin/__zoo_phone__/denoise/dfn/%2e%2e/x",
            "$origin/__zoo_phone__/denoise/dfn/manifest.json?x=1",
            "https://example.com/__zoo_phone__/denoise/dfn/manifest.json",
            "$origin/denoise/dfn/manifest.json",
        )) assertNull(phoneDeepFilterPath(origin, url))
    }
}
