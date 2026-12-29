plugins { id("com.android.library") }

val translations by
    tasks.registering(Sync::class) {
        from("../../../frontend/src/lib/i18n/locales")
        into(layout.buildDirectory.dir("generated/app-assets/locales"))
    }

val emojiCatalogs by tasks.registering(Sync::class) {
    from("../../../frontend/src/lib/emoji") {
        include("shortcodes.json", "emoji-kitchen.json")
    }
    from("../../../frontend/public/emojibase-data") {
        include("*/data.json", "*/messages.json", "LICENSE")
    }
    into(layout.buildDirectory.dir("generated/app-assets/emoji"))
}

android.sourceSets["main"].assets.srcDir(layout.buildDirectory.dir("generated/app-assets"))
tasks.named("preBuild") { dependsOn(translations, emojiCatalogs) }
