plugins { id("com.android.library") }

android {
    buildFeatures.buildConfig = true
    defaultConfig {
        buildConfigField("String", "APPLICATION_ID", "\"${rootProject.extra["appId"]}\"")
    }
}

dependencies {
    implementation("com.google.firebase:firebase-messaging:24.1.1")
    implementation("androidx.core:core:1.16.0")
    implementation("io.ktor:ktor-client-okhttp:3.1.3")
    implementation("com.squareup.okhttp3:okhttp:5.3.2")
}
