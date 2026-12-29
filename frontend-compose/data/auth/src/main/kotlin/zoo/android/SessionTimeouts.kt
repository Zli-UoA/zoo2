package zoo.android

import io.ktor.client.HttpClientConfig
import io.ktor.client.plugins.HttpTimeout

fun HttpClientConfig<*>.sessionTimeouts() {
    install(HttpTimeout) {
        requestTimeoutMillis = 120_000
        socketTimeoutMillis = 90_000
    }
}
