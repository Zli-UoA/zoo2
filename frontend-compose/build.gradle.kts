import com.android.build.gradle.LibraryExtension
import groovy.json.JsonSlurper
import org.jetbrains.kotlin.gradle.dsl.JvmTarget
import org.jetbrains.kotlin.gradle.dsl.KotlinAndroidProjectExtension

plugins {
    id("com.android.library") version "8.13.2" apply false
    id("com.android.application") version "8.13.2" apply false
    kotlin("android") version "2.3.20" apply false
    kotlin("multiplatform") version "2.3.20" apply false
    kotlin("plugin.serialization") version "2.3.20" apply false
    id("org.jetbrains.compose") version "1.11.1" apply false
    id("org.jetbrains.kotlin.plugin.compose") version "2.3.20" apply false
}

val androidEnabled = providers.gradleProperty("zoo.android").orNull == "true"
val reauthHost = providers.gradleProperty("zoo.android.reauthHost").orNull ?: "zli.chat"
require(Regex("[a-z0-9.-]+").matches(reauthHost)) { "zoo.android.reauthHost はホスト名にしてください" }
extra["reauthHost"] = reauthHost
extra["appVersionCode"] = providers.gradleProperty("zoo.android.versionCode").orNull?.toInt() ?: 1
extra["appVersionName"] = providers.gradleProperty("zoo.android.versionName").orNull ?: "0.1.0"

// Gradle と CI は同じ依存定義を使う。実装への参照は同じ機能内に限る。
@Suppress("UNCHECKED_CAST")
val modules = JsonSlurper().parse(file("gradle/modules.json")) as Map<String, Map<String, Any>>
fun Map<String, Any>.edges(field: String) = (this[field] as? List<*>)?.map { it as String }.orEmpty()

val active = mutableSetOf<String>()
val visited = mutableSetOf<String>()
fun checkModule(name: String) {
    check(name !in active) { "Android module cycle: ${(active + name).joinToString(" -> ")} -> $name" }
    if (!visited.add(name)) return
    active.add(name)
    val spec = modules.getValue(name)
    for (target in spec.edges("test")) {
        check(target in modules) { "Unknown Android test dependency: $name -> $target" }
        if (name.startsWith("feature:")) {
            check(target.substringBefore(':') in setOf("core", "data", "testing", "electric4k")) {
                "Cross-feature tests belong to shell or androidApp: $name -> $target"
            }
        }
    }
    for (target in spec.edges("api") + spec.edges("implementation")) {
        val layer = target.substringBefore(':')
        val allowed = when (name.substringBefore(':')) {
            "core" -> layer == "core"
            "data" -> layer in setOf("core", "electric4k")
            "feature" -> layer == "core" || target.startsWith("$name:")
            "shell" -> layer in setOf("core", "feature", "shell") || target == "platform:update"
            "platform" -> layer in setOf("core", "data", "platform") ||
                (name == "platform:phone" && target == "feature:calls")
            "androidApp" -> layer !in setOf("testing", "ui-preview")
            "testing" -> layer in setOf("core", "data", "testing", "electric4k")
            "ui-preview" -> layer in setOf("core", "feature", "shell")
            else -> false
        }
        check(allowed) { "Forbidden Android dependency: $name -> $target" }
        checkModule(target)
    }
    active.remove(name)
}
modules.keys.forEach(::checkModule)

// 分割前にルートで実行した単体テストは、JVM へ移したテストも含めて検証する。
if (androidEnabled) tasks.register("testDebugUnitTest") {
    group = "verification"
    description = "Run all Android debug and JVM unit tests"
    dependsOn(modules.mapNotNull { (module, spec) ->
        if (spec["kind"] == "upstream" || findProject(":$module") == null) null
        else if (spec["kind"] == "jvm") ":$module:jvmTest" else ":$module:testDebugUnitTest"
    })
}

// Robolectric の各 SDK は一度だけ展開し、機能ごとの JVM から共有する。
val sdkDirectory = layout.buildDirectory.dir("robolectric-sdks")
val prepareRobolectricSdks by tasks.registering(Sync::class) {
    val sdkVersions = listOf(
        "8.0.0_r4-robolectric-r1-i7", "9-robolectric-4913185-2-i7", "11-robolectric-6757853-i7",
        "13-robolectric-9030017-i7", "15-robolectric-13954326-i7",
    )
    sdkVersions.forEach { version ->
        from(configurations.detachedConfiguration(dependencies.create("org.robolectric:android-all-instrumented:$version")).apply {
            isTransitive = false
        })
    }
    into(sdkDirectory)
}

fun Project.configureLibrary(module: String, resources: Boolean) {
    pluginManager.apply("com.android.library")
    pluginManager.apply("org.jetbrains.kotlin.android")
    pluginManager.apply("org.jetbrains.kotlin.plugin.compose")
    extensions.configure<LibraryExtension> {
        namespace = "zoo.android." + module.replace(':', '.').replace("-", "")
        compileSdk = 36
        defaultConfig { minSdk = 26 }
        compileOptions {
            sourceCompatibility = JavaVersion.VERSION_17
            targetCompatibility = JavaVersion.VERSION_17
        }
        testOptions.unitTests.isIncludeAndroidResources = resources
    }
    extensions.configure<KotlinAndroidProjectExtension> {
        compilerOptions {
            jvmTarget.set(JvmTarget.JVM_17)
            optIn.add("kotlin.time.ExperimentalTime")
        }
    }
    dependencies {
        add("implementation", "org.jetbrains.compose.material3:material3:1.9.0")
        add("implementation", "org.jetbrains.kotlinx:kotlinx-serialization-json:1.8.1")
        add("implementation", "org.jetbrains.kotlinx:kotlinx-coroutines-core:1.10.2")
        add("implementation", "io.ktor:ktor-client-core:3.1.3")
        add("implementation", "org.jetbrains.kotlinx:kotlinx-datetime:0.7.1-0.6.x-compat")
        add("testImplementation", kotlin("test-junit"))
        add("testImplementation", "org.jetbrains.kotlinx:kotlinx-coroutines-test:1.10.2")
        add("testImplementation", "io.ktor:ktor-client-mock:3.1.3")
        if (resources) {
            add("testImplementation", "androidx.compose.ui:ui-test-junit4:1.9.0")
            add("testImplementation", "androidx.activity:activity-compose:1.10.1")
            add("testImplementation", "org.robolectric:robolectric:4.16.1")
        }
    }
}

subprojects {
    // Electric4k の Clock と Instant を使う側も同じ互換版にそろえる。
    configurations.configureEach {
        resolutionStrategy.force("org.jetbrains.kotlinx:kotlinx-datetime:0.7.1-0.6.x-compat")
    }
    val module = path.removePrefix(":")
    val spec = modules[module] ?: return@subprojects
    val kind = spec["kind"]
    val robolectric = spec["robolectric"] == true
    if (kind == null || kind == "preview" || kind == "fixtures") configureLibrary(module, robolectric)
    if (androidEnabled && robolectric) {
        tasks.withType<Test>().configureEach {
            maxHeapSize = "1g"
            dependsOn(prepareRobolectricSdks)
            inputs.dir(sdkDirectory).withPathSensitivity(PathSensitivity.RELATIVE)
            systemProperty("robolectric.offline", "true")
            systemProperty("robolectric.dependency.dir", sdkDirectory.get().asFile.absolutePath)
            if (spec["captures"] == true) {
                val legacy = module in (gradle.extra["legacyCaptures"] as Set<*>)
                val captures = if (legacy) rootProject.layout.projectDirectory.dir("androidApp/build/reports/ui")
                    else layout.buildDirectory.dir(if (kind == "preview") "reports/android-ui" else "reports/ui").get()
                if (legacy) systemProperty("zoo.uiScreenshotDir", captures.asFile.absolutePath)
                if (name == "testReleaseUnitTest") mustRunAfter("testDebugUnitTest")
                if (name == "testDebugUnitTest") outputs.dir(captures)
                outputs.doNotCacheIf("CI uploads UI captures written by the tests") { true }
            }
        }
    }
    afterEvaluate {
        val scopes = when (kind) {
            "jvm" -> listOf("commonMainApi", "commonMainImplementation", "jvmTestImplementation")
            "shared" -> listOf("commonMainApi", "commonMainImplementation", "androidUnitTestImplementation")
            else -> listOf("api", "implementation", "testImplementation")
        }
        val edges = scopes.zip(listOf("api", "implementation", "test")) { scope, key ->
            scope to spec.edges(key).map { ":$it" }
        }.toMap()
        if (androidEnabled) edges.forEach { (scope, targets) ->
            targets.forEach { dependencies.add(scope, project(it)) }
        }
        configurations.configureEach {
            val scope = name
            // AGP はテスト用クラスパスに本体の参照も複製する。テストからの参照を本体へは通さない。
            val allowed = edges[scope] ?: when {
                !isCanBeResolved -> emptyList()
                scope.contains("test", ignoreCase = true) -> edges.values.flatten()
                else -> edges.getValue(scopes[0]) + edges.getValue(scopes[1])
            }
            dependencies.withType<ProjectDependency>().all {
                check(path == ":$module" || path in allowed) {
                    "Declare $module $scope -> $path in gradle/modules.json"
                }
            }
        }
    }
}
