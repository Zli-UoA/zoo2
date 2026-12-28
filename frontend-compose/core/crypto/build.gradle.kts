import java.security.MessageDigest

plugins {
    id("com.android.library")
}

abstract class CryptoBindings : Exec() {
    @get:OutputDirectory abstract val outputDirectory: DirectoryProperty
}

val jnaVersion = "5.17.0"
dependencies {
    implementation("net.java.dev.jna:jna:$jnaVersion@aar")
    testImplementation("net.java.dev.jna:jna:$jnaVersion")
}

// zoo-crypto の UniFFI バインディング（crates/zoo-crypto-ffi、#353）。
// - Android の各 ABI の .so は cargo-ndk で作り、jniLibs に入れる。
// - Kotlin のバインディングは、ホスト向けにビルドした .so から uniffi-bindgen で作る。
// - 単体テスト（JVM）は、同じホストの .so を JNA で読む。
// cargo と cargo-ndk、ANDROID_NDK_HOME が要る（`nix develop .#android`、CI Android と同じ）。
run {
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
    // UniFFI の生成先を AGP に登録し、ソースを読むコンパイルと Lint の両方に生成タスクを伝える。
    androidComponents.onVariants { variant ->
        val bindings = tasks.register<CryptoBindings>("generate" + variant.name.replaceFirstChar(Char::uppercase) + "CryptoBindings") {
            description = "Generate the Kotlin bindings of zoo-crypto-ffi with uniffi-bindgen."
            dependsOn(buildCryptoHost)
            inputs.file(hostLibrary).withPathSensitivity(PathSensitivity.RELATIVE)
            cryptoCommand(listOf(
                "run", "--locked", "--quiet", "--features", "cli", "--bin", "uniffi-bindgen", "--",
                "generate", hostLibrary.relativeTo(cryptoCrate).path, "--language", "kotlin", "--no-format",
            ))
            doFirst {
                val target = outputDirectory.get().asFile
                target.deleteRecursively()
                args("--out-dir", target.relativeTo(cryptoCrate).path)
            }
        }
        variant.sources.java?.addGeneratedSourceDirectory(bindings, CryptoBindings::outputDirectory)
    }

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
    }
}
