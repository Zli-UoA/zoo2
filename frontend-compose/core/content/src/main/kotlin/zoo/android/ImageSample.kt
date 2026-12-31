package zoo.android

fun imageSampleSize(width: Int, height: Int, maxEdge: Int = 2048): Int {
    require(width > 0 && height > 0) { "Invalid image dimensions" }
    require(maxEdge > 0) { "Invalid image limit" }
    var sample = 1
    while ((maxOf(width, height).toLong() + sample - 1) / sample > maxEdge) sample *= 2
    return sample
}
