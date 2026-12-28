plugins { id("com.android.library") }

dependencies {
    implementation("androidx.core:core:1.16.0")
    implementation("androidx.activity:activity-compose:1.10.1")
    implementation("androidx.lifecycle:lifecycle-runtime-compose:2.9.0")
    implementation("androidx.webkit:webkit:1.12.1")
    implementation("com.google.zxing:core:3.5.3")
}

val zapBridge by tasks.registering(Sync::class) {
    from("../../../ios/Sources/Resources/zap-bridge.js")
    into(layout.buildDirectory.dir("generated/app-assets/zap-native"))
}

android.sourceSets["main"].assets.srcDir(layout.buildDirectory.dir("generated/app-assets"))
tasks.named("preBuild") { dependsOn(zapBridge) }
