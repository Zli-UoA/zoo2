package zoo

import java.net.InetAddress

fun isPublicPreviewAddress(address: InetAddress): Boolean {
    if (address.isAnyLocalAddress || address.isLoopbackAddress || address.isLinkLocalAddress ||
        address.isSiteLocalAddress || address.isMulticastAddress) return false
    val bytes = address.address.map { it.toInt() and 255 }
    val (a, b, c, d) = bytes
    if (bytes.size == 4) {
        return a in 1..223 && !(a == 100 && b in 64..127) &&
            !(a == 192 && (b == 0 && c in listOf(0, 2) || b == 88 && c == 99)) &&
            !(a == 198 && (b in 18..19 || b == 51 && c == 100)) &&
            !(a == 203 && b == 0 && c == 113)
    }
    // Global unicast, excluding protocol assignments, 6to4 and documentation.
    return a in 0x20..0x3f && !(a == 0x20 && (b == 2 || b == 1 && (c < 2 || c == 13 && d == 184))) &&
        !(a == 0x3f && b == 0xff && c < 16)
}
