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

    @Test("自分しかいない入室と SFU の部屋は送らない")
    func skipped() {
        let clock = FakeClock()
        var timer = makeTimer(clock)
        timer.start()
        timer.roomState(peers: 0, mode: "mesh")
        #expect(timer.connected() == nil)
        #expect(timer.abandon() == nil)
        timer.start()
        timer.roomState(peers: 3, mode: "sfu")
        #expect(timer.connected() == nil)
        #expect(timer.failed() == nil)
    }

    @Test("room_state の前に抜けたら送らず、後なら abandoned を送る")
    func abandon() throws {
        let clock = FakeClock()
        var timer = makeTimer(clock)
        timer.start()
        #expect(timer.abandon() == nil)
        // 送らなかった入室は終わっている。
        timer.roomState(peers: 1, mode: "mesh")
        #expect(timer.abandon() == nil)
        timer.start()
        clock.advance(ms: 10)
        timer.roomState(peers: 1, mode: "mesh")
        // #require に mutating のメソッド呼び出しを渡すと、Xcode 27.2 ではマクロの展開先でコンパイルできない。
        let finished = timer.abandon()
        let report = try #require(finished)
        #expect(report.outcome == .abandoned)
        #expect(report.roomStateMs == 10)
    }

    @Test("つながる前に SFU に切り替わったら、送らずに計測を終える")
    func cancel() {
        let clock = FakeClock()
        var timer = makeTimer(clock)
        timer.start()
        timer.roomState(peers: 1, mode: "mesh")
        timer.cancel()
        #expect(timer.connected() == nil)
        #expect(timer.failed() == nil)
        #expect(timer.abandon() == nil)
    }

    @Test("入室し直すと前の入室の計測を捨てる")
    func restart() throws {
        let clock = FakeClock()
        var timer = makeTimer(clock)
        timer.start()
        timer.media()
        clock.advance(ms: 500)
        timer.start()
        clock.advance(ms: 30)
        timer.roomState(peers: 1, mode: "mesh")
        // #require に mutating のメソッド呼び出しを渡すと、Xcode 27.2 ではマクロの展開先でコンパイルできない。
        let finished = timer.connected()
        let report = try #require(finished)
        #expect(report.mediaMs == nil)
        #expect(report.roomStateMs == 30)
        #expect(report.connectedMs == 0)
    }

    @Test("経路の種類は既知のものだけを送る")
    func candidateType() {
        #expect(CallConnectReport.normalizedCandidateType("relay") == "relay")
        #expect(CallConnectReport.normalizedCandidateType("host") == "host")
        #expect(CallConnectReport.normalizedCandidateType("tcp") == "unknown")
        #expect(CallConnectReport.normalizedCandidateType(nil) == "unknown")
    }

    @Test("送る JSON は backend の形に合わせ、値がないものは省く")
    func body() throws {
        var report = CallConnectReport(outcome: .connected, mediaMs: 120, roomStateMs: 340, connectedMs: 1820, peers: 2)
        report.candidateType = "srflx"
        let json = try #require(JSONSerialization.jsonObject(with: report.telemetryBody()) as? [String: Any])
        let events = try #require(json["events"] as? [[String: Any]])
        try #require(events.count == 1)
        let event = events[0]
        #expect(event["kind"] as? String == "call_connect")
        #expect(event["platform"] as? String == "ios")
        #expect(event["mode"] as? String == "mesh")
        #expect(event["outcome"] as? String == "connected")
        #expect(event["media_ms"] as? Int == 120)
        #expect(event["room_state_ms"] as? Int == 340)
        #expect(event["connected_ms"] as? Int == 1820)
        #expect(event["peers"] as? Int == 2)
        #expect(event["candidate_type"] as? String == "srflx")

        let failed = CallConnectReport(outcome: .abandoned, roomStateMs: 10, peers: 1)
        let other = try #require(JSONSerialization.jsonObject(with: failed.telemetryBody()) as? [String: Any])
        let first = try #require((other["events"] as? [[String: Any]])?.first)
        #expect(Set(first.keys) == ["kind", "platform", "mode", "outcome", "room_state_ms", "peers"])
    }
}
