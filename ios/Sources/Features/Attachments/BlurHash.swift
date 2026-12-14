import SwiftUI
import UIKit

/// Web の `blurhash` パッケージと同じ手順で BlurHash を復号する。
enum BlurHash {
    /// Web の `image-preview.tsx` と同じく、166文字を超える値は描画しない。
    static let maxLength = 166
    static let size = 32

    private static let alphabet = Array("0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz#$%*+,-.:;=?@[]^_{|}~".utf8)
    private static let digits: [UInt8: Int] = Dictionary(uniqueKeysWithValues: alphabet.enumerated().map { ($1, $0) })

    /// 幅と高さが `size` の RGBA（アルファは不透明）。長さ・文字・構成が不正なら `nil`。
    static func pixels(_ hash: String, width: Int = size, height: Int = size, punch: Double = 1) -> [UInt8]? {
        let bytes = Array(hash.utf8)
        guard bytes.count >= 6, bytes.count <= maxLength, width > 0, height > 0,
              let sizeFlag = decode83(bytes[0..<1]) else { return nil }
        let componentsY = sizeFlag / 9 + 1, componentsX = sizeFlag % 9 + 1
        guard bytes.count == 4 + 2 * componentsX * componentsY,
              let quantisedMaximum = decode83(bytes[1..<2]),
              let dc = decode83(bytes[2..<6]) else { return nil }
        let maximum = Double(quantisedMaximum + 1) / 166
        var colors = [(r: Double, g: Double, b: Double)]()
        colors.reserveCapacity(componentsX * componentsY)
        colors.append((srgbToLinear(dc >> 16), srgbToLinear((dc >> 8) & 255), srgbToLinear(dc & 255)))
        for index in 1..<(componentsX * componentsY) {
            guard let value = decode83(bytes[(4 + index * 2)..<(6 + index * 2)]) else { return nil }
            colors.append((signedSquare(Double(value / 361 - 9) / 9) * maximum * punch,
                           signedSquare(Double((value / 19) % 19 - 9) / 9) * maximum * punch,
                           signedSquare(Double(value % 19 - 9) / 9) * maximum * punch))
        }
        let cosX = (0..<componentsX).map { i in (0..<width).map { cos(Double.pi * Double(i) * Double($0) / Double(width)) } }
        let cosY = (0..<componentsY).map { j in (0..<height).map { cos(Double.pi * Double(j) * Double($0) / Double(height)) } }
        var result = [UInt8](repeating: 255, count: width * height * 4)
        for y in 0..<height {
            for x in 0..<width {
                var r = 0.0, g = 0.0, b = 0.0
                for j in 0..<componentsY {
                    for i in 0..<componentsX {
                        let basis = cosX[i][x] * cosY[j][y]
                        let color = colors[i + j * componentsX]
                        r += color.r * basis; g += color.g * basis; b += color.b * basis
                    }
                }
                let offset = (y * width + x) * 4
                result[offset] = linearToSrgb(r); result[offset + 1] = linearToSrgb(g); result[offset + 2] = linearToSrgb(b)
            }
        }
        return result
    }

    static func image(_ hash: String) -> UIImage? {
        guard let pixels = pixels(hash),
              let provider = CGDataProvider(data: Data(pixels) as CFData),
              let cgImage = CGImage(width: size, height: size, bitsPerComponent: 8, bitsPerPixel: 32, bytesPerRow: size * 4,
                                    space: CGColorSpaceCreateDeviceRGB(),
                                    bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.noneSkipLast.rawValue),
                                    provider: provider, decode: nil, shouldInterpolate: true, intent: .defaultIntent)
        else { return nil }
        return UIImage(cgImage: cgImage)
    }

    private static func decode83(_ bytes: ArraySlice<UInt8>) -> Int? {
        var value = 0
        for byte in bytes {
            guard let digit = digits[byte] else { return nil }
            value = value * 83 + digit
        }
        return value
    }

    private static func srgbToLinear(_ value: Int) -> Double {
        let v = Double(value) / 255
        return v <= 0.04045 ? v / 12.92 : pow((v + 0.055) / 1.055, 2.4)
    }

    private static func linearToSrgb(_ value: Double) -> UInt8 {
        let v = max(0, min(1, value))
        let scaled = v <= 0.0031308 ? v * 12.92 * 255 + 0.5 : (1.055 * pow(v, 1 / 2.4) - 0.055) * 255 + 0.5
        return UInt8(max(0, min(255, scaled)))
    }

    private static func signedSquare(_ value: Double) -> Double { value < 0 ? -(value * value) : value * value }
}

extension MessageAttachment {
    /// Web の `imageAspectRatio`。寸法が整数でない・0以下のときは 4/3、それ以外は 0.1〜10 に収める。
    static func boundedAspectRatio(width: Int?, height: Int?, fallback: Double = 4.0 / 3.0) -> Double {
        guard let width, let height, width > 0, height > 0 else { return fallback }
        return min(10, max(0.1, Double(width) / Double(height)))
    }

    var placeholderAspectRatio: Double { Self.boundedAspectRatio(width: width, height: height) }
}

/// 画像を読み込む前の枠。BlurHash が無い・復号できないときは単色の枠だけを描く。
struct BlurHashPlaceholder: View {
    let hash: String?
    @State private var image: UIImage?

    var body: some View {
        Color.clear
            .overlay {
                if let image {
                    // 32×32 の全体を枠の寸法へ伸縮し、縦長・横長でも上下左右の色を切り落とさない。
                    Image(uiImage: image).resizable().interpolation(.medium)
                } else {
                    Rectangle().fill(.quaternary)
                }
            }
            .clipped()
            .accessibilityHidden(true)
            .task(id: hash) {
                guard let hash else { image = nil; return }
                image = await BlurHashCache.image(hash)
            }
    }
}

@MainActor
enum BlurHashCache {
    private static let cache = NSCache<NSString, UIImage>()

    static func image(_ hash: String) async -> UIImage? {
        if let cached = cache.object(forKey: hash as NSString) { return cached }
        let decoded = await decode(hash)
        if let decoded { cache.setObject(decoded, forKey: hash as NSString) }
        return decoded
    }

    @concurrent
    nonisolated private static func decode(_ hash: String) async -> UIImage? { BlurHash.image(hash) }
}
