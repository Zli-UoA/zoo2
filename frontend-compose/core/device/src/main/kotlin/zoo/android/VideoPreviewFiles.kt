package zoo.android

import androidx.compose.foundation.layout.*
import androidx.compose.runtime.*
import java.io.File
import zoo.android.ui.*

// Activity の再作成では表示中の動画を消さず、プロセスの初回だけ前回の残りを回収する。
class VideoPreviewFiles {
    private var initialized = false

    @Synchronized
    fun directory(cacheDir: File): File {
        if (!initialized) {
            clear(cacheDir)
            initialized = true
        }
        return File(cacheDir, "video-preview").apply { mkdirs() }
    }

    @Synchronized
    fun clear(cacheDir: File) {
        File(cacheDir, "video-preview").listFiles()?.forEach { it.delete() }
        // 旧版でキャッシュ直下に作った動画も対象にする。
        cacheDir.listFiles()?.forEach {
            if (it.name.startsWith("zoo-preview-") && it.name.endsWith(".video") && it.isFile) it.delete()
        }
    }
}

val videoPreviewFiles = VideoPreviewFiles()
