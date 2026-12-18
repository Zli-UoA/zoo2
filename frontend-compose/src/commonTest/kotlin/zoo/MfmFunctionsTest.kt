package zoo

import kotlin.test.*

class MfmFunctionsTest {
    @Test
    fun everyAdvertisedFunctionHasAValidatedDefinition() {
        val expected = setOf(
            "tada", "jelly", "twitch", "shake", "spin", "jump", "bounce", "flip",
            "x2", "x3", "x4", "scale", "position", "fg", "bg", "border", "font", "blur",
            "rainbow", "sparkle", "rotate", "ruby", "unixtime", "clickable",
        )
        assertEquals(expected, supportedMfmFunctions)
        for (name in expected) {
            assertEquals(name, mfmFunction("$name body").name)
            assertEquals("body", mfmFunction("$name body").body)
            assertEquals("effect", parseInline("$[$name body]").single().kind)
        }
    }

    @Test
    fun durationsRequireUnitsAndRejectNonFiniteOrInjectedValues() {
        assertEquals(.5f, mfmFunction("spin.speed=1ms x").seconds("speed", 1.5f))
        assertEquals(2.5f, mfmFunction("spin.speed=2500ms x").seconds("speed", 1.5f))
        assertEquals(86400f, mfmFunction("spin.speed=999999s x").seconds("speed", 1.5f))
        assertEquals(-86400f, mfmFunction("spin.delay=-999999s x").seconds("delay", 0f, true))
        for (raw in listOf("NaN", "Infinity", "1", "1e3s", "0s;display:none", "-Infinitys")) {
            assertEquals(1.5f, mfmFunction("spin.speed=$raw x").seconds("speed", 1.5f), raw)
        }
        assertEquals(-.25f, mfmFunction("spin.delay=-250ms x").seconds("delay", 0f, true))
    }
}
