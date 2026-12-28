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
