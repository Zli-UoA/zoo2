import java.security.MessageDigest
import java.net.URI
import java.io.IOException

plugins {
    id("com.android.library") version "8.13.2" apply false
    id("com.android.application") version "8.13.2" apply false
    kotlin("multiplatform") version "2.3.20"
    kotlin("plugin.serialization") version "2.3.20"
    id("org.jetbrains.compose") version "1.11.1"
    id("org.jetbrains.kotlin.plugin.compose") version "2.3.20"
}

val androidEnabled = providers.gradleProperty("zoo.android").orNull == "true"
if (androidEnabled) apply(plugin = "com.android.library")
val jnaVersion = "5.17.0"

kotlin {
    compilerOptions { optIn.addAll("kotlin.time.ExperimentalTime") }
    if (androidEnabled) androidTarget { compilerOptions { jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17) } }
    sourceSets {
        commonMain.dependencies {
            implementation(project(":electric4k"))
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
                // zoo-crypto の UniFFI バインディング（#353）が使う。Android の各 ABI の libjnidispatch.so は aar に入っている。
                implementation("net.java.dev.jna:jna:$jnaVersion@aar")
            }
        }
        // 単体テストは JVM で動くので、ホストの libjnidispatch を持つ jar も入れる。
        if (androidEnabled) named("androidUnitTest") { dependencies {
            implementation("net.java.dev.jna:jna:$jnaVersion")
            implementation("androidx.compose.ui:ui-test-junit4:1.9.0")
            implementation("org.robolectric:robolectric:4.16.1")
            implementation("com.squareup.okhttp3:mockwebserver:4.12.0")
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

// Electric4k currently uses kotlinx.datetime.Clock/Instant. Keep the compatibility
// artifact consistent across the app and upstream module.
allprojects { configurations.configureEach { resolutionStrategy.force(
    "org.jetbrains.kotlinx:kotlinx-datetime:0.7.1-0.6.x-compat",
) } }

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
    lockFile.set(layout.projectDirectory.file("fonts.lock"))
    destination.set(layout.buildDirectory.dir("downloadedFonts"))
}
val catalogResources by tasks.registering(Sync::class) {
    from("src/commonMain/composeResources")
    from(downloadComposeFonts) { into("font") }
    into(layout.buildDirectory.dir("generated/composeResources"))
}
compose.resources {
    customDirectory("commonMain", catalogResources.map { layout.buildDirectory.dir("generated/composeResources").get() })
}

if (androidEnabled) extensions.configure<com.android.build.gradle.LibraryExtension> {
    namespace = "works.zli.zoo.shared"
    compileSdk = 35
    defaultConfig { minSdk = 26; testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner" }
    testOptions.unitTests.isIncludeAndroidResources = true
    compileOptions { sourceCompatibility = JavaVersion.VERSION_17; targetCompatibility = JavaVersion.VERSION_17 }
}

if (androidEnabled) dependencies {
    add("debugImplementation", "androidx.compose.ui:ui-test-manifest:1.9.0")
}

// zoo-crypto の UniFFI バインディング（crates/zoo-crypto-ffi、#353）。
// - Android の各 ABI の .so は cargo-ndk で作り、jniLibs に入れる。
// - Kotlin のバインディングは、ホスト向けにビルドした .so から uniffi-bindgen で作る。
// - 単体テスト（JVM）は、同じホストの .so を JNA で読む。
// cargo と cargo-ndk、ANDROID_NDK_HOME が要る（`nix develop .#android`、CI Android と同じ）。
if (androidEnabled) {
    val cryptoCrate = rootDir.resolve("../crates/zoo-crypto-ffi").canonicalFile
    val hostLibraryDir = layout.buildDirectory.dir("generated/uniffi/host").get().asFile
    val hostLibrary = hostLibraryDir.resolve(System.mapLibraryName("zoo_crypto_ffi"))
    val cargoHome = providers.environmentVariable("CARGO_HOME").orElse(System.getProperty("user.home") + "/.cargo").get()
    fun version(vararg args: String) = providers.exec {
        workingDir(cryptoCrate)
        commandLine(*args)
    }.standardOutput.asText

    val isMac = System.getProperty("os.name") == "Mac OS X"
    val cargoVersion = version("cargo", "--version")
    val rustVersion = version("rustc", "-vV")
    val ccVersion = version("cc", "--version").map { it.lineSequence().first() }
    val linkerVersion = if (isMac) version("xcrun", "ld", "-version_details") else version("ld", "--version")

    fun Exec.cryptoCommand(arguments: List<String>) {
        group = "zoo crypto"
        workingDir(cryptoCrate)
        // Keep crate names in relative paths (both crates have src/lib.rs and Cargo.toml).
        inputs.files(fileTree(rootDir.parentFile) {
            include("rust-toolchain.toml")
            for (crate in listOf("zoo-crypto", "zoo-crypto-ffi")) {
                include("crates/$crate/src/**", "crates/$crate/Cargo.*", "crates/$crate/build.rs", "crates/$crate/uniffi.toml")
            }
        }).withPathSensitivity(PathSensitivity.RELATIVE)
        // The closest ancestor takes precedence. Keep its distance in the key, but
        // ignore empty scopes so relocating the checkout alone does not invalidate it.
        fun trackConfig(scope: String, dir: File) {
            val files = listOf(dir.resolve("config"), dir.resolve("config.toml"))
            if (files.any { it.isFile }) {
                inputs.files(files).withPropertyName(scope).withPathSensitivity(PathSensitivity.RELATIVE)
            }
        }
        val home = File(cargoHome).canonicalFile
        trackConfig("cargoHomeConfig", home)
        generateSequence(cryptoCrate) { it.parentFile }.forEachIndexed { depth, ancestor ->
            val dir = ancestor.resolve(".cargo")
            if (dir != home) trackConfig("cargoConfigDepth$depth", dir)
        }
        inputs.property("cargo", cargoVersion)
        inputs.property("rustc", rustVersion)
        inputs.property("cc", ccVersion)
        inputs.property("linker", linkerVersion)
        inputs.property("os", System.getProperty("os.name"))
        inputs.property("osVersion", System.getProperty("os.version"))
        inputs.property("arch", System.getProperty("os.arch"))
        if (isMac) {
            inputs.property("sdk", version("xcrun", "--show-sdk-version"))
        }
        // Do not inherit signing secrets, compiler wrappers or user-supplied flags.
        setEnvironment(listOf("PATH", "HOME", "CARGO_HOME", "RUSTUP_HOME", "SDKROOT", "DEVELOPER_DIR").mapNotNull { key ->
            providers.environmentVariable(key).orNull?.let { key to it }
        }.toMap())
        environment("CARGO_TARGET_DIR", cryptoCrate.resolve("target"))
        environment("CARGO_PROFILE_DEV_DEBUG", "0")
        environment("CARGO_ENCODED_RUSTFLAGS", listOf(
            "--remap-path-prefix=${rootDir.parentFile}=/zoo",
            "--remap-path-prefix=$cargoHome=/cargo",
        ).joinToString("\u001f"))
        inputs.property("arguments", arguments)
        commandLine(listOf("cargo") + arguments)
        outputs.cacheIf { true }
    }

    val buildCryptoHost by tasks.registering(Exec::class) {
        description = "Build zoo-crypto-ffi for the host (bindgen and JVM unit tests)."
        // Mach-O otherwise records Cargo's absolute target path as the library ID.
        val linkerArgs = if (isMac) {
            listOf("--", "-C", "link-arg=-Wl,-install_name,@rpath/${hostLibrary.name}")
        } else emptyList()
        cryptoCommand(listOf("rustc", "--locked", "--lib", "--crate-type", "cdylib") + linkerArgs)
        outputs.file(hostLibrary)
        doLast {
            cryptoCrate.resolve("target/debug/${hostLibrary.name}").copyTo(hostLibrary, overwrite = true)
        }
    }
    val cryptoBindingsDir = layout.buildDirectory.dir("generated/uniffi/kotlin").get().asFile
    val generateCryptoBindings by tasks.registering(Exec::class) {
        description = "Generate the Kotlin bindings of zoo-crypto-ffi with uniffi-bindgen."
        dependsOn(buildCryptoHost)
        inputs.file(hostLibrary).withPathSensitivity(PathSensitivity.RELATIVE)
        outputs.dir(cryptoBindingsDir)
        doFirst { cryptoBindingsDir.deleteRecursively() }
        cryptoCommand(listOf(
            "run", "--locked", "--quiet", "--features", "cli", "--bin", "uniffi-bindgen", "--",
            "generate", hostLibrary.relativeTo(cryptoCrate).path, "--language", "kotlin", "--no-format",
            "--out-dir", cryptoBindingsDir.relativeTo(cryptoCrate).path,
        ))
    }
    kotlin.sourceSets.named("androidMain") { kotlin.srcDir(generateCryptoBindings) }

    // docs/e2ee.md の「共有の暗号コア」の【決定】と同じ ABI。flake.nix の androidRustTargets と合わせる。
    val cryptoAbis = mapOf(
        "arm64-v8a" to "aarch64-linux-android",
        "armeabi-v7a" to "armv7-linux-androideabi",
        "x86_64" to "x86_64-linux-android",
    )
    val cryptoJniLibsDir = layout.buildDirectory.dir("generated/uniffi/jniLibs").get().asFile
    val buildCryptoAndroid by tasks.registering(Exec::class) {
        description = "Build zoo-crypto-ffi for the Android ABIs with cargo-ndk."
        val ndk = providers.environmentVariable("ANDROID_NDK_HOME")
        val ndkProperties = ndk.map { File(it, "source.properties") }
        val cargoNdk = version("cargo", "ndk", "--version")
        val apiLevel = "26"
        // Cargo may reuse a linked .so when cargo-ndk changes the underlying clang.
        // Isolate its intermediate files using the same tool inputs Gradle tracks.
        val targetDir = ndkProperties.zip(cargoNdk) { properties, tool ->
            val key = MessageDigest.getInstance("SHA-256")
                .digest("${properties.readText()}\u0000$tool".toByteArray())
                .joinToString("") { "%02x".format(it) }
            cryptoCrate.resolve("target/android-api$apiLevel-$key")
        }
        inputs.file(ndkProperties).withPathSensitivity(PathSensitivity.RELATIVE)
        inputs.property("cargoNdk", cargoNdk)
        outputs.dir(cryptoJniLibsDir)
        cryptoCommand(listOf("ndk") + cryptoAbis.keys.flatMap { listOf("-t", it) } +
            listOf("-P", apiLevel, "build", "--locked", "--release", "--lib"))
        doFirst {
            (this as Exec).apply {
                environment("ANDROID_NDK_HOME", ndk.get())
                environment("CARGO_TARGET_DIR", targetDir.get())
            }
        }
        // cargo-ndk -o copies every .so in target. Only publish the requested library.
        doLast {
            cryptoJniLibsDir.deleteRecursively()
            for ((abi, triple) in cryptoAbis) {
                val library = targetDir.get().resolve("$triple/release/libzoo_crypto_ffi.so")
                library.copyTo(cryptoJniLibsDir.resolve("$abi/${library.name}"))
            }
        }
    }
    extensions.configure<com.android.build.gradle.LibraryExtension> {
        sourceSets.getByName("main").jniLibs.srcDir(cryptoJniLibsDir)
    }
    // AGP 8.13 resolves jniLibs to plain directories, losing the producer dependency.
    // Both APK and AAR consume the library's merged JNI folders. JVM tests do not.
    tasks.matching { it.name.startsWith("merge") && it.name.endsWith("JniLibFolders") }.configureEach {
        dependsOn(buildCryptoAndroid)
    }
    tasks.withType<Test>().configureEach {
        dependsOn(buildCryptoHost)
        inputs.file(hostLibrary).withPathSensitivity(PathSensitivity.RELATIVE)
        systemProperty("jna.library.path", hostLibraryDir.absolutePath)
        systemProperty("zoo.uiScreenshotDir", layout.buildDirectory.dir("reports/ui").get().asFile.absolutePath)
    }
}
