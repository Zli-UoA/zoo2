package zoo.android

import android.app.Activity
import android.content.Intent
import android.os.Bundle

/**
 * App Links（`https://zli.chat/android/reauth-callback`）の受け口。受け取った URI を [MainActivity] に渡して
 * すぐ閉じる。[MainActivity] は `FLAG_ACTIVITY_CLEAR_TOP` で上に重なった Custom Tabs を閉じ、
 * `FLAG_ACTIVITY_SINGLE_TOP` で今のインスタンス（メモリーの鍵を持つ画面）のまま `onNewIntent` で受け取る。
 */
class ReauthCallbackActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        intent?.data?.let { uri ->
            startActivity(
                Intent(this, MainActivity::class.java)
                    .setAction(ACTION_REAUTH_CALLBACK)
                    .setData(uri)
                    .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
            )
        }
        finish()
    }

    companion object {
        const val ACTION_REAUTH_CALLBACK = "works.zli.zoo.REAUTH_CALLBACK"
    }
}
