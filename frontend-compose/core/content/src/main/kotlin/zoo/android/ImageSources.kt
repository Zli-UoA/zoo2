package zoo.android

import io.ktor.http.Url
import zoo.publicUrl
import zoo.endpoint

const val FOREGROUND_IMAGE_PARALLELISM = 6

fun normalizedImageSource(base: String, source: String): Url? {
    if (source.startsWith("//")) return null
    return publicUrl(if (source.startsWith('/')) endpoint(base, source) else source)
}
