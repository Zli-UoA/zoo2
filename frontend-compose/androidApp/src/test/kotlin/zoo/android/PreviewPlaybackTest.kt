package zoo.android

import android.widget.VideoView
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import zoo.ApiException

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class PreviewPlaybackTest {
    @get:Rule val files = TemporaryFolder()

    private class Player : VideoView(RuntimeEnvironment.getApplication()) {
        var playing = false
        var position = 0
        override fun isPlaying() = playing
        override fun start() { playing = true }
        override fun pause() { playing = false }
        override fun stopPlayback() { playing = false }
        override fun getCurrentPosition() = position
        override fun seekTo(msec: Int) { position = msec }
    }

    @Test fun startupAndLogoutRemoveOnlyPreviewVideos() {
        val cache = files.root
        val legacy = files.newFile("zoo-preview-123.video")
        val unrelated = files.newFile("another.video")
        val old = files.newFolder("video-preview").resolve("orphan.video").apply { createNewFile() }
        val previews = VideoPreviewFiles()
        val active = previews.directory(cache).resolve("active.video").apply { createNewFile() }
        assertFalse(old.exists())
        assertFalse(legacy.exists())
        previews.directory(cache)
        assertTrue(active.exists())
        previews.clear(cache)
        assertFalse(active.exists())
        assertTrue(unrelated.exists())
    }

    @Test fun returnChecksAccessAndResumesWithoutDownloadingAgainUntilClosed() = runBlocking {
        val playback = PreviewPlayback()
        val file = files.newFile()
        val first = Player()
        playback.open({ "initial" }) { file }
        playback.prepared(first)
        first.position = 12_345
        playback.pause()
        assertFalse(first.playing)
        assertTrue(file.exists())

        var checked = false
        val resumed = playback.open({ checked = true; "renewed" }) { error("unexpected download") }
        assertTrue(checked)
        assertEquals(file, resumed)
        val second = Player()
        playback.prepared(second)
        assertEquals(12_345, second.position)
        assertTrue(second.playing)
        playback.close()
        assertFalse(second.playing)
        assertFalse(file.exists())
    }

    @Test fun lostAccessDeletesTheFileBeforeReturningToTheViewer() = runBlocking {
        val playback = PreviewPlayback()
        val file = files.newFile()
        playback.open({ "initial" }) { file }
        playback.pause()
        try {
            playback.open({ throw ApiException(403) }) { error("unexpected download") }
            error("revoked media was returned")
        } catch (failure: ApiException) {
            assertEquals(403, failure.status)
        }
        assertFalse(file.exists())
    }
}
