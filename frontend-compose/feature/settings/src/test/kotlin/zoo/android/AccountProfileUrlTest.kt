package zoo.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class AccountProfileUrlTest {
    @Test fun accountSettingsOpenOnTheIssuerOrigin() {
        assertEquals("https://zoo.example/settings/profile", accountProfileUrl("https://zoo.example/api/auth"))
        assertEquals("http://localhost:8080/settings/profile", accountProfileUrl("http://localhost:8080/api/auth/"))
        assertNull(accountProfileUrl("zoo.example/api/auth"))
        assertNull(accountProfileUrl("javascript:alert(1)"))
    }
}
