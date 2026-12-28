package zoo.android

import io.ktor.http.*

/** The API client disables redirects; public images may legitimately use a CDN redirect. */
class ImageHttpFailure(val status: Int) : IllegalStateException("Image request failed: $status")
