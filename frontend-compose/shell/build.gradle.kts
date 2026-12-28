plugins { id("com.android.library") }

dependencies {
    implementation("androidx.core:core:1.16.0")
    implementation("androidx.activity:activity-compose:1.10.1")
    implementation("androidx.lifecycle:lifecycle-runtime-compose:2.9.0")
    testImplementation("com.squareup.okhttp3:mockwebserver:5.3.2")
}
