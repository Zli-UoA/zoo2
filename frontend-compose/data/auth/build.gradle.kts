plugins { id("com.android.library") }

android {
    sourceSets.named("main") { java.srcDir("src/main/proto-generated") }
    buildFeatures.buildConfig = true
    defaultConfig {
        buildConfigField("String", "REAUTH_HOST", "\"${rootProject.extra["reauthHost"]}\"")
    }
}

dependencies {
    implementation("io.ktor:ktor-client-okhttp:3.1.3")
    implementation("com.squareup.okhttp3:okhttp:5.3.2")
    implementation("com.squareup.okhttp3:okhttp-sse:5.3.2")
    implementation("com.connectrpc:connect-kotlin-okhttp:0.7.0")
    implementation("com.connectrpc:connect-kotlin-google-javalite-ext:0.7.0")
    implementation("com.google.protobuf:protobuf-javalite:4.37.1")
    implementation("androidx.lifecycle:lifecycle-runtime-compose:2.9.0")
    implementation("androidx.credentials:credentials:1.5.0")
    implementation("androidx.credentials:credentials-play-services-auth:1.5.0")
    implementation("androidx.browser:browser:1.9.0")
    testImplementation("com.squareup.okhttp3:mockwebserver:5.3.2")
    testImplementation("com.squareup.okhttp3:okhttp-tls:5.3.2")
}
