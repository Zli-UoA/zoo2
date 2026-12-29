plugins { id("com.android.library") }

dependencies {
    testImplementation("com.squareup.okhttp3:mockwebserver:5.3.2")
    implementation("androidx.activity:activity-compose:1.10.1")
    implementation("org.jsoup:jsoup:1.22.1")
    implementation("androidx.core:core:1.16.0")
    implementation("androidx.lifecycle:lifecycle-runtime-compose:2.9.0")
    implementation("com.squareup.okhttp3:okhttp:5.3.2")
    implementation("androidx.webkit:webkit:1.12.1")
}
