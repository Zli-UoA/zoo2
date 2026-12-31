import java.security.MessageDigest
import java.net.URI
import java.io.IOException

plugins {
    kotlin("multiplatform")
    kotlin("plugin.serialization")
    id("org.jetbrains.compose")
    id("org.jetbrains.kotlin.plugin.compose")
}

val androidEnabled = providers.gradleProperty("zoo.android").orNull == "true"
if (androidEnabled) apply(plugin = "com.android.library")

kotlin {
    compilerOptions { optIn.addAll("kotlin.time.ExperimentalTime") }
    if (androidEnabled) androidTarget { compilerOptions { jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17) } }
    sourceSets {
        commonMain.dependencies {
            implementation(compose.runtime)
            implementation(compose.foundation)
            implementation(compose.material3)
            implementation(compose.components.resources)
            implementation("io.ktor:ktor-client-core:3.1.3")
            implementation("org.jetbrains.kotlinx:kotlinx-coroutines-core:1.10.2")
            implementation("org.jetbrains.kotlinx:kotlinx-serialization-json:1.8.1")
            implementation("org.jetbrains.kotlinx:kotlinx-datetime:0.7.1-0.6.x-compat")
        }
        if (androidEnabled) named("androidMain") {
            dependencies {
                implementation("io.ktor:ktor-client-okhttp:3.1.3"); implementation("com.squareup.okhttp3:okhttp:5.3.2")
                implementation("com.squareup.okhttp3:okhttp-sse:5.3.2")
            }
        }
        if (androidEnabled) named("androidUnitTest") { dependencies {
            implementation("androidx.compose.ui:ui-test-junit4:1.9.0")
            implementation("org.robolectric:robolectric:4.16.1")
            implementation("com.squareup.okhttp3:mockwebserver:5.3.2")
        } }
        if (androidEnabled) named("androidInstrumentedTest") { dependencies {
            implementation(kotlin("test"))
            implementation("androidx.test.ext:junit:1.3.0")
            implementation("androidx.test:runner:1.7.0")
        } }
        commonTest.dependencies {
            implementation(kotlin("test"))
            implementation("io.ktor:ktor-client-mock:3.1.3")
            implementation("org.jetbrains.kotlinx:kotlinx-coroutines-test:1.10.2")
        }
    }
}

// Fonts are downloaded into build/, never checked in. Both archives and extracted
// font bytes are pinned; a checksum mismatch fails the build before resource generation.
@CacheableTask
abstract class DownloadComposeFonts : DefaultTask() {
    @get:Inject abstract val archives: ArchiveOperations

    @get:InputFile
    @get:PathSensitive(PathSensitivity.RELATIVE)
    abstract val lockFile: RegularFileProperty

    @get:OutputDirectory abstract val destination: DirectoryProperty

    @TaskAction
    fun download() {
        fun sha(file: File): String {
            val digest = MessageDigest.getInstance("SHA-256")
            file.inputStream().use { stream ->
                val buffer = ByteArray(8192)
                var length = stream.read(buffer)
                while (length >= 0) {
                    digest.update(buffer, 0, length)
                    length = stream.read(buffer)
                }
            }
            return digest.digest().joinToString("") { "%02x".format(it) }
        }
        val downloads = temporaryDir.apply { mkdirs() }
        val output = destination.get().asFile.apply { deleteRecursively(); mkdirs() }
        lockFile.get().asFile.readLines().filter { it.isNotBlank() && !it.startsWith("#") }.forEach { line ->
            val (name, checksum, url, member, fontChecksum) = line.split('|')
            val target = output.resolve(name)
            val source = downloads.resolve(checksum)
            if (!source.isFile || sha(source) != checksum) {
                val pending = downloads.resolve("$checksum.part")
                for (attempt in 1..3) {
                    try {
                        val connection = URI(url).toURL().openConnection().apply {
                            connectTimeout = 30_000
                            readTimeout = 60_000
                        }
                        connection.getInputStream().use { input -> pending.outputStream().use { input.copyTo(it) } }
                        break
                    } catch (error: IOException) {
                        pending.delete()
                        if (attempt == 3) throw error
                    }
                }
                check(sha(pending) == checksum) { "Font source checksum mismatch: $name" }
                pending.copyTo(source, overwrite = true)
                pending.delete()
            }
            val font = if (member == "-") source else
                archives.tarTree(archives.gzip(source)).matching { include(member) }.singleFile
            check(sha(font) == fontChecksum) { "Font checksum mismatch: $name" }
            font.copyTo(target, overwrite = true)
        }
    }
}
val downloadComposeFonts by tasks.registering(DownloadComposeFonts::class) {
    lockFile.set(rootProject.layout.projectDirectory.file("fonts.lock"))
    destination.set(layout.buildDirectory.dir("downloadedFonts"))
}
val catalogResources by tasks.registering(Sync::class) {
    from("src/commonMain/composeResources")
    from(downloadComposeFonts) { into("font") }
    into(layout.buildDirectory.dir("generated/composeResources"))
}
compose.resources {
    // モジュールを移しても APK 内のフォントとライセンスのパスを変えない。
    packageOfResClass = "zoo_compose.generated.resources"
    customDirectory("commonMain", catalogResources.map { layout.buildDirectory.dir("generated/composeResources").get() })
}

if (androidEnabled) extensions.configure<com.android.build.gradle.LibraryExtension> {
    namespace = "works.zli.zoo.shared"
    compileSdk = 36
    defaultConfig { minSdk = 26; testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner" }
    testOptions.unitTests.isIncludeAndroidResources = true
    compileOptions { sourceCompatibility = JavaVersion.VERSION_17; targetCompatibility = JavaVersion.VERSION_17 }
}

if (androidEnabled) dependencies {
    add("debugImplementation", "androidx.compose.ui:ui-test-manifest:1.9.0")
}
