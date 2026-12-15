import CoreGraphics
import Foundation

/// 通話の映像タイルの拡大率と表示位置。式は Web・Android とそろえる
/// （100%〜800%、「−」「＋」は ×1.25・÷1.25、スライダーは対数）。
/// 拡大した状態は保持しない。全画面を開くたびに 100% から始める。
struct CallVideoZoom: Equatable {
    static let minScale: Double = 1
    static let maxScale: Double = 8
    static let step: Double = 1.25

    private(set) var scale: Double = minScale
    /// 中央からのずれ（pt）。拡大後の映像が表示枠からはみ出さない範囲に収める。
    private(set) var offset: CGSize = .zero

    var canZoomIn: Bool { scale < Self.maxScale }
    var canZoomOut: Bool { scale > Self.minScale }
    var percent: Int { Int((scale * 100).rounded()) }

    static func clampScale(_ scale: Double) -> Double {
        guard scale.isFinite else { return minScale }
        return min(max(scale, minScale), maxScale)
    }

    /// 倍率をスライダーの位置（0〜1）へ。log(倍率) / log(最大倍率)。
    static func sliderPosition(for scale: Double) -> Double {
        log(clampScale(scale)) / log(maxScale)
    }

    /// スライダーの位置（0〜1）を倍率へ。最大倍率 ^ 位置。
    static func scale(forSliderPosition position: Double) -> Double {
        let position = position.isFinite ? min(max(position, 0), 1) : 0
        return clampScale(pow(maxScale, position))
    }

    /// 倍率 `scale` のとき、大きさ `size` の枠で動かせる範囲に `offset` を収める。
    /// 中央を基準に拡大するので、片側に動かせるのは size × (scale − 1) / 2 まで。
    static func clampOffset(_ offset: CGSize, scale: Double, in size: CGSize) -> CGSize {
        let factor = (clampScale(scale) - 1) / 2
        let maxX = max(0, size.width * factor)
        let maxY = max(0, size.height * factor)
        return CGSize(width: min(max(offset.width, -maxX), maxX),
                      height: min(max(offset.height, -maxY), maxY))
    }

    /// 倍率を変え、今の表示位置を新しい倍率で動かせる範囲に収め直す。
    mutating func setScale(_ scale: Double, in size: CGSize) {
        self.scale = Self.clampScale(scale)
        offset = Self.clampOffset(offset, scale: self.scale, in: size)
    }

    mutating func zoomIn(in size: CGSize) { setScale(scale * Self.step, in: size) }
    mutating func zoomOut(in size: CGSize) { setScale(scale / Self.step, in: size) }

    mutating func setSliderPosition(_ position: Double, in size: CGSize) {
        setScale(Self.scale(forSliderPosition: position), in: size)
    }

    mutating func setOffset(_ offset: CGSize, in size: CGSize) {
        self.offset = Self.clampOffset(offset, scale: scale, in: size)
    }

    mutating func reset() { self = CallVideoZoom() }
}
