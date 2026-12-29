package zoo.android

import android.content.SharedPreferences
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/** 同じログイン中の入力を順に保存し、送信前に、それまでの書き込みが完了したかを返す。 */
open class InputWriter {
    private val io = Dispatchers.IO.limitedParallelism(1)

    open fun edit(input: SharedPreferences): SharedPreferences.Editor = input.edit()

    open suspend fun flush(input: SharedPreferences): Boolean = withContext(io) {
        input.edit().commit()
    }
}
