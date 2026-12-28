plugins { kotlin("multiplatform") }

kotlin {
    jvm { compilerOptions { jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17) } }
    sourceSets.commonMain.dependencies {
        api(project(":core:domain"))
        api(project(":core:mvi"))
    }
}
