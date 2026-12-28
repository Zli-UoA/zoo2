plugins { id("com.android.library") }

dependencies {
    implementation("androidx.core:core:1.16.0")
}

tasks.withType<Test>().configureEach {
    inputs.file("../../../client-types/fixtures/translation-detect-corpus.json")
        .withPathSensitivity(PathSensitivity.RELATIVE)
}
