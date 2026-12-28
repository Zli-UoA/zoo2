import groovy.json.JsonSlurper

pluginManagement {
    repositories {
        google()
        gradlePluginPortal()
        mavenCentral()
    }
}
dependencyResolutionManagement {
    repositories {
        google()
        mavenCentral()
        exclusiveContent {
            forRepository {
                ivy {
                    name = "Electric4kSource"
                    url = uri("https://github.com/Kai-Z-JP/Electric4k/archive/")
                    patternLayout { artifact("[revision].tar.gz") }
                    metadataSources { artifact() }
                }
            }
            filter { includeModule("io.github.kai-z-jp", "electric4k-source") }
        }
    }
}
rootProject.name = "zoo-compose"

@Suppress("UNCHECKED_CAST")
val modules = JsonSlurper().parse(file("gradle/modules.json")) as Map<String, Map<String, Any>>
val android = providers.gradleProperty("zoo.android").orNull == "true"
val preview = providers.gradleProperty("zoo.uiPreview").orNull == "true"
for ((module, spec) in modules) {
    if (spec["kind"] == "preview" && !preview) continue
    if (android || spec["kind"] in setOf("upstream", "shared")) include(":$module")
}

// 移動前のコマンドでクラス名を指定した場合だけ、現在のテストの所有者に渡す。
// 無指定の :androidApp:testDebugUnitTest は CI が OS 入口だけを選ぶためにも使う。
val requested = gradle.startParameter.taskNames.toMutableList()
val legacyCaptures = mutableSetOf<String>()
for ((index, task) in requested.withIndex()) {
    if (!android || task !in setOf(":testDebugUnitTest", ":androidApp:testDebugUnitTest")) continue
    if (requested.getOrNull(index + 1) != "--tests") continue
    val pattern = requested.getOrNull(index + 2) ?: continue
    val test = Regex("""(?:^|[*.])(\w+Test)(?:[.*]|$)""").find(pattern)?.groupValues?.get(1) ?: continue
    val owner = modules.keys.singleOrNull { name ->
        val directory = findProject(":$name")?.projectDir ?: return@singleOrNull false
        listOf("test", "commonTest", "androidUnitTest", "jvmTest").any { source ->
            directory.resolve("src/$source/kotlin").walkTopDown().any { it.name == "$test.kt" }
        }
    } ?: continue
    val spec = modules.getValue(owner)
    requested[index] = if (spec["kind"] == "jvm") ":$owner:jvmTest" else ":$owner:testDebugUnitTest"
    if (task == ":androidApp:testDebugUnitTest" && spec["captures"] == true && owner != "androidApp") {
        legacyCaptures.add(owner)
    }
}
if (requested != gradle.startParameter.taskNames) gradle.startParameter.setTaskNames(requested)
gradle.extra["legacyCaptures"] = legacyCaptures
