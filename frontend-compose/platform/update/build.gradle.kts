plugins { id("com.android.library") }

android {
    buildFeatures.aidl = true
    buildFeatures.buildConfig = true
    defaultConfig {
        buildConfigField("String", "VERSION_NAME", "\"${rootProject.extra["appVersionName"]}\"")
        buildConfigField("int", "VERSION_CODE", rootProject.extra["appVersionCode"].toString())
    }
}

dependencies {
    implementation("dev.rikka.shizuku:api:13.1.5")
    implementation("dev.rikka.shizuku:provider:13.1.5")
    implementation("androidx.work:work-runtime-ktx:2.10.1")
    implementation("io.ktor:ktor-client-okhttp:3.1.3")
    implementation("com.squareup.okhttp3:okhttp:5.3.2")
}
