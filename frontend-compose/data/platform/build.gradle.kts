plugins { id("com.android.library") }

android {
    buildFeatures.buildConfig = true
    defaultConfig {
        buildConfigField("String", "REAUTH_HOST", "\"${rootProject.extra["reauthHost"]}\"")
    }
}

dependencies {
    implementation("com.caverock:androidsvg-aar:1.4")
    implementation("androidx.core:core:1.16.0")
    implementation("androidx.exifinterface:exifinterface:1.4.1")
    implementation("io.ktor:ktor-client-okhttp:3.1.3")
    implementation("com.squareup.okhttp3:okhttp:5.3.2")
    implementation("com.squareup.okhttp3:okhttp-sse:5.3.2")
    testImplementation("com.squareup.okhttp3:mockwebserver:5.3.2")
    testImplementation("com.squareup.okhttp3:okhttp-tls:5.3.2")
}
