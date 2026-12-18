import Foundation
import Testing
@testable import Zoo

/// テストから進める時計（秒）。
private final class FakeClock {
    var time: TimeInterval = 100
    func advance(ms: Double) { time += ms / 1000 }
}

@Suite("通話の接続時間の計測")
struct CallConnectTimingTests {
    private func makeTimer(_ clock: FakeClock) -> CallConnectTimer { CallConnectTimer(now: { clock.time }) }

    @Test("入室から最初の相手とつながるまでを送る")
    func connected() throws {
        let clock = FakeClock()
        var timer = makeTimer(clock)
        timer.start()
        clock.advance(ms: 120)
        timer.media()
        clock.advance(ms: 220)
        timer.roomState(peers: 2, mode: "mesh")
        clock.advance(ms: 1820)
        // #require に mutating のメソッド呼び出しを渡すと、Xcode 27.2 ではマクロの展開先でコンパイルできない。
        let finished = timer.connected()
        let report = try #require(finished)
        #expect(report == CallConnectReport(outcome: .connected, mediaMs: 120, roomStateMs: 340, connectedMs: 1820, peers: 2))
        // 1 入室で 1 回だけ。
        #expect(timer.connected() == nil)
        #expect(timer.failed() == nil)
        #expect(timer.abandon() == nil)
    }

    @Test("マイクの時刻が取れなければ media_ms を省く")
    func withoutMedia() throws {
        let clock = FakeClock()
        var timer = makeTimer(clock)
        timer.start()
        clock.advance(ms: 50)
        timer.roomState(peers: 1, mode: nil)
        // #require に mutating のメソッド呼び出しを渡すと、Xcode 27.2 ではマクロの展開先でコンパイルできない。
        let finished = timer.failed()
        let report = try #require(finished)
        #expect(report.outcome == .failed)
        #expect(report.mediaMs == nil)
        #expect(report.roomStateMs == 50)
        #expect(report.connectedMs == nil)
    }
}
