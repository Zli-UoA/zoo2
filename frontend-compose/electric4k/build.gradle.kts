import java.security.MessageDigest

plugins {
    id("com.android.library") apply false
    kotlin("multiplatform")
    kotlin("plugin.serialization")
}

val androidEnabled = providers.gradleProperty("zoo.android").orNull == "true"
if (androidEnabled) apply(plugin = "com.android.library")

// Resolve a public, immutable source archive through Gradle's normal dependency cache.
// No library source, submodule or local Maven publication is committed to this repository.
val upstreamCommit = "c11481aa17c2366453cf74bbc539e2b6eea748fd"
val upstreamSha256 = "d830bb69c8c73b4e7724535665553cb724fc646aed68bc4df92ef68cd27d8768"
val upstreamArchive by configurations.creating {
    isCanBeConsumed = false
    isCanBeResolved = true
    isTransitive = false
}
dependencies {
    upstreamArchive("io.github.kai-z-jp:electric4k-source:$upstreamCommit@tar.gz")
}
val unpackUpstream by tasks.registering(Sync::class) {
    inputs.property("upstreamCommit", upstreamCommit)
    inputs.property("upstreamSha256", upstreamSha256)
    from(provider {
        val archive = upstreamArchive.singleFile
        val digest = MessageDigest.getInstance("SHA-256")
        archive.inputStream().use { input ->
            val buffer = ByteArray(8192)
            var length = input.read(buffer)
            while (length >= 0) {
                digest.update(buffer, 0, length)
                length = input.read(buffer)
            }
        }
        val actual = digest.digest().joinToString("") { "%02x".format(it) }
        check(actual == upstreamSha256) { "Electric4k archive checksum does not match the pinned commit" }
        tarTree(resources.gzip(archive))
    }) {
        eachFile { relativePath = RelativePath(true, *relativePath.segments.drop(1).toTypedArray()) }
        includeEmptyDirs = false
        include("*/src/commonMain/**", "*/src/androidMain/**", "*/LICENSE", "*/NOTICE")
    }
    into(layout.buildDirectory.dir("upstream"))
}

kotlin {
    compilerOptions { optIn.addAll("kotlin.time.ExperimentalTime") }
    if (androidEnabled) androidTarget { compilerOptions { jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17) } }
    sourceSets {
        commonMain {
            kotlin.srcDir(unpackUpstream.map { it.destinationDir.resolve("src/commonMain/kotlin") })
            dependencies {
                api("io.ktor:ktor-client-core:3.1.3")
                api("org.jetbrains.kotlinx:kotlinx-coroutines-core:1.10.2")
                api("org.jetbrains.kotlinx:kotlinx-serialization-json:1.8.1")
                implementation("org.jetbrains.kotlinx:kotlinx-datetime:0.7.1-0.6.x-compat")
            }
        }
        if (androidEnabled) named("androidMain") {
            kotlin.srcDir(unpackUpstream.map { it.destinationDir.resolve("src/androidMain/kotlin") })
            dependencies {
                implementation("io.ktor:ktor-client-okhttp:3.1.3")
                implementation("com.squareup.okhttp3:okhttp:5.3.2")
                implementation("com.squareup.okhttp3:okhttp-sse:5.3.2")
            }
        }
    }
}

if (androidEnabled) extensions.configure<com.android.build.gradle.LibraryExtension> {
    namespace = "works.zli.zoo.electric4k"
    compileSdk = 35
    defaultConfig { minSdk = 26 }
    compileOptions { sourceCompatibility = JavaVersion.VERSION_17; targetCompatibility = JavaVersion.VERSION_17 }
}
