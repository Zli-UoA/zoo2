plugins { id("com.android.library") }

dependencies {
    implementation("androidx.webkit:webkit:1.12.1")
    implementation("io.github.huarangmeng:latex-renderer:1.6.3")
    implementation("dev.snipme:highlights:1.2.0")
    runtimeOnly("io.github.huarangmeng:latex-fonts-katex:1.6.3")
}
