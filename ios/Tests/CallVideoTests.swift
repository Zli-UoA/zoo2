import Foundation
import Testing
@testable import Zoo

@Suite("通話の映像のシグナル")
struct CallVideoSignalTests {
    @Test("ブラウザーの deflate-raw で圧縮した SDP を展開でき、往復できる")
    func packing() throws {
        // Python の zlib（wbits=-15、raw deflate）で圧縮した値。Web の CompressionStream("deflate-raw") と同じ形式。
        let packed = "K7M14OXKt9VVMDEzNDQ3NjQxMDAxNjAwNTQ2NlMwUvD0U/AMMFEwNDLXMwBCQ16uYltdXq4SWwMFoL5E2/Si/NICK6dQPxcfVwUDBUMFI14uAA=="
        let sdp = "v=0\r\no=- 4611731400430051336 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\na=group:BUNDLE 0 1 2\r\n"
        #expect(CallSdpPacking.unpack(packed) == sdp)
        let roundTrip = try #require(CallSdpPacking.pack(sdp))
        #expect(CallSdpPacking.unpack(roundTrip) == sdp)
        #expect(CallSdpPacking.isAvailable)
        #expect(CallSdpPacking.unpack("bm90LWRlZmxhdGU=") == nil)
        #expect(CallSdpPacking.unpack("%%%") == nil)
    }

    @Test("o= 行のセッション ID で、作り直した接続のオファーを見分ける")
    func origin() {
        #expect(CallSdpPacking.origin("v=0\r\no=- 4611731400430051336 2 IN IP4 127.0.0.1\r\n") == "4611731400430051336")
        #expect(CallSdpPacking.origin("v=0\r\n") == nil)
    }

    @Test("映像付きのオファーは sdp を省き、z と mids を送る")
    func encodeOffer() throws {
        let signal = CallSignal(type: "offer", z: "abc", mids: CallVideoMids(camera: "1", screen: "2"))
        let json = try signal.json()
        guard case .object(let object) = json else { Issue.record("オブジェクトではありません"); return }
        #expect(object["sdp"] == nil)
        #expect(object["z"] == .string("abc"))
        #expect(object["mids"] == .object(["camera": .string("1"), "screen": .string("2")]))
        #expect(signal.fitsSignalLimit)
        #expect(!CallSignal(type: "offer", z: String(repeating: "a", count: 6_450)).fitsSignalLimit)
    }
}

@Suite("通話の映像の画質の調整")
struct CallVideoQualityTests {
    private func sample(_ index: Int, loss: Double, rtt: Double = 50) -> CallLinkSample {
        CallLinkSample(at: Double(index) * 2_000, packetsSent: Double(index) * 100, rttMs: rtt,
                       reports: ["r": .init(seq: Double(index), fractionLost: loss)])
    }

    @Test("悪い判定が 2 回続いたら 1 段下げる")
    func stepDown() {
        var quality = CallLinkQuality()
        #expect(quality.push(sample(0, loss: 0)) == nil)
        #expect(quality.push(sample(1, loss: 0.05)) == nil)
        #expect(quality.push(sample(2, loss: 0.05)) == .medium)
        #expect(quality.push(sample(3, loss: 0.05)) == nil)
        // 「悪い」では low より下げない。
        #expect(quality.push(sample(4, loss: 0.05)) == .low)
        #expect(quality.push(sample(5, loss: 0.05)) == nil)
        #expect(quality.push(sample(6, loss: 0.05)) == nil)
        #expect(quality.level == .low)
    }

    @Test("とても悪い判定が 3 回続いたら映像を止め、良い判定が 5 回続いたら paused から戻す")
    func audioGuard() {
        var quality = CallLinkQuality()
        _ = quality.push(sample(0, loss: 0))
        #expect(quality.push(sample(1, loss: 0.2)) == nil)
        #expect(quality.push(sample(2, loss: 0.2)) == .medium)
        #expect(quality.push(sample(3, loss: 0.2)) == .audio)
        for index in 4..<8 { #expect(quality.push(sample(index, loss: 0)) == nil) }
        #expect(quality.push(sample(8, loss: 0)) == .paused)
        #expect(!quality.audioOnly)
    }

    @Test("相手の数と CPU で段階を抑え、Web と同じ表で設定する")
    func encodings() {
        #expect(CallVideoQuality.effectiveLevel(.high, peerCount: 2) == .high)
        #expect(CallVideoQuality.effectiveLevel(.high, peerCount: 3) == .medium)
        #expect(CallVideoQuality.effectiveLevel(.high, peerCount: 1, cpuLimited: true) == .medium)
        #expect(CallVideoQuality.effectiveLevel(.high, peerCount: 3, cpuLimited: true) == .low)
        #expect(CallVideoQuality.effectiveLevel(.paused, peerCount: 3) == .paused)
        #expect(CallVideoQuality.encoding(.camera, level: .high, peerCount: 1)
            == CallVideoEncoding(active: true, scaleResolutionDownBy: 1, maxFramerate: 15, maxBitrate: 400_000))
        #expect(CallVideoQuality.encoding(.camera, level: .low, peerCount: 1).maxBitrate == 100_000)
        #expect(!CallVideoQuality.encoding(.camera, level: .paused, peerCount: 1).active)
        #expect(CallVideoQuality.encoding(.screen, level: .paused, peerCount: 1).active)
        #expect(!CallVideoQuality.encoding(.screen, level: .audio, peerCount: 1).active)
    }
}
