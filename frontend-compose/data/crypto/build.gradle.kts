plugins {
    id("com.android.library")
    kotlin("plugin.serialization")
}

dependencies {
    testImplementation("net.java.dev.jna:jna:5.17.0")
}

val hostLibrary = project(":core:crypto").layout.buildDirectory.dir("generated/uniffi/host")
tasks.withType<Test>().configureEach {
    dependsOn(":core:crypto:buildCryptoHost")
    inputs.dir(hostLibrary).withPathSensitivity(PathSensitivity.RELATIVE)
    systemProperty("jna.library.path", hostLibrary.get().asFile.absolutePath)
}
