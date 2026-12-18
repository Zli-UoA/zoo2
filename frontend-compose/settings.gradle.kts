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
        exclusiveContent {
            forRepository {
                ivy {
                    name = "MfmKtGitHubReleases"
                    url = uri("https://github.com/samunohito/mfm.kt/releases/download/")
                    patternLayout { artifact("v[revision]/mfm-[revision].[ext]") }
                    metadataSources { artifact() }
                }
            }
            filter { includeModule("com.github.samunohito", "mfm.kt") }
        }
    }
}
rootProject.name = "zoo-compose"
include(":electric4k")

if (providers.gradleProperty("zoo.android").orNull == "true") include(":androidApp")

if (providers.gradleProperty("zoo.uiPreview").orNull == "true") include(":ui-preview")
