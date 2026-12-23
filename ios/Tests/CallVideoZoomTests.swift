import CoreGraphics
import Foundation
import Testing
@testable import Zoo

@Suite("通話の映像の拡大")
struct CallVideoZoomTests {
    let size = CGSize(width: 800, height: 400)

    @Test("100% から始まり、＋は ×1.25、−は ÷1.25 で 100%〜800% に収まる")
    func steps() {
        var zoom = CallVideoZoom()
        #expect(zoom.scale == 1)
        #expect(!zoom.canZoomOut)
        zoom.zoomOut(in: size)
        #expect(zoom.scale == 1)
        zoom.zoomIn(in: size)
        #expect(zoom.scale == 1.25)
        #expect(zoom.percent == 125)
        zoom.zoomOut(in: size)
        #expect(zoom.scale == 1)
        for _ in 0..<20 { zoom.zoomIn(in: size) }
        #expect(zoom.scale == 8)
        #expect(!zoom.canZoomIn)
        #expect(zoom.percent == 800)
    }

    @Test("スライダーは対数で、端と中点が 1・√8・8 倍になる")
    func slider() {
        #expect(CallVideoZoom.sliderPosition(for: 1) == 0)
        #expect(abs(CallVideoZoom.sliderPosition(for: 8) - 1) < 1e-9)
        #expect(abs(CallVideoZoom.sliderPosition(for: 2) - 1.0 / 3) < 1e-9)
        #expect(abs(CallVideoZoom.scale(forSliderPosition: 0.5) - 8.0.squareRoot()) < 1e-9)
        #expect(CallVideoZoom.scale(forSliderPosition: -1) == 1)
        #expect(CallVideoZoom.scale(forSliderPosition: 2) == 8)
        #expect(CallVideoZoom.scale(forSliderPosition: .nan) == 1)
        for scale in [1.0, 1.25, 3.3, 8.0] {
            #expect(abs(CallVideoZoom.scale(forSliderPosition: CallVideoZoom.sliderPosition(for: scale)) - scale) < 1e-9)
        }
        #expect(CallVideoZoom.clampScale(0.5) == 1)
        #expect(CallVideoZoom.clampScale(20) == 8)
        #expect(CallVideoZoom.clampScale(.infinity) == 1)
    }

    @Test("移動は、拡大した映像が枠からはみ出さない範囲に収める")
    func pan() {
        var zoom = CallVideoZoom()
        zoom.setOffset(CGSize(width: 50, height: -50), in: size)
        #expect(zoom.offset == .zero)
        zoom.setScale(2, in: size)
        zoom.setOffset(CGSize(width: 1000, height: -1000), in: size)
        #expect(zoom.offset == CGSize(width: 400, height: -200))
        zoom.setOffset(CGSize(width: -100, height: 50), in: size)
        #expect(zoom.offset == CGSize(width: -100, height: 50))
        // 縮めると、新しい倍率の範囲へ寄せ直す。
        zoom.setOffset(CGSize(width: 400, height: 200), in: size)
        zoom.setScale(1.5, in: size)
        #expect(zoom.offset == CGSize(width: 200, height: 100))
        zoom.setScale(1, in: size)
        #expect(zoom.offset == .zero)
    }

    @Test("リセットで 100% と中央に戻る")
    func reset() {
        var zoom = CallVideoZoom()
        zoom.setSliderPosition(1, in: size)
        zoom.setOffset(CGSize(width: 100, height: 100), in: size)
        zoom.reset()
        #expect(zoom == CallVideoZoom())
    }
}
