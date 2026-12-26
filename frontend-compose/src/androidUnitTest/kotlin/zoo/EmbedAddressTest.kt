package zoo

import java.net.InetAddress
import kotlin.test.Test
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class EmbedAddressTest {
    @Test fun acceptsOnlyPublicDnsAnswers() {
        for (ip in listOf("127.0.0.1", "10.0.0.1", "169.254.169.254", "100.64.0.1", "192.0.2.1",
            "198.18.0.1", "203.0.113.1", "::1", "fc00::1", "fe80::1", "2001:db8::1", "2002::1")) {
            assertFalse(isPublicPreviewAddress(InetAddress.getByName(ip)), ip)
        }
        for (ip in listOf("8.8.8.8", "2606:4700:4700::1111")) {
            assertTrue(isPublicPreviewAddress(InetAddress.getByName(ip)), ip)
        }
    }
}
