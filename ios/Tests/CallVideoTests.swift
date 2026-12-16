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

    @Test("形の違う mids は映像なしとして読み、イベントを止めない")
    func decodeMids() throws {
        func decode(_ json: String) throws -> CallSignal? {
            guard case .signal(_, let signal) = try CallEvent.decode(name: "signal", data: Data(json.utf8)) else { return nil }
            return signal
        }
        let valid = try #require(try decode(#"{"from_session_id":"p","signal":{"type":"offer","z":"x","mids":{"camera":"1","screen":"2"}}}"#))
        #expect(valid.mids == CallVideoMids(camera: "1", screen: "2"))
        #expect(valid.z == "x")
        let same = try #require(try decode(#"{"from_session_id":"p","signal":{"type":"offer","z":"x","mids":{"camera":"1","screen":"1"}}}"#))
        #expect(same.mids == nil)
        let wrong = try #require(try decode(#"{"from_session_id":"p","signal":{"type":"offer","z":"x","mids":"1"}}"#))
        #expect(wrong.mids == nil)
        let declined = try #require(try decode(#"{"from_session_id":"p","signal":{"type":"video_declined"}}"#))
        #expect(declined.type == "video_declined")
    }

    @Test("参加者の映像の状態を読み、古いサーバーではオフとする")
    func participant() throws {
        let data = Data(#"{"participant":{"session_id":"s","user_id":"u","user_name":"n","display_name":"","is_muted":false,"video_capable":true,"is_video_on":true,"is_screen_sharing":true}}"#.utf8)
        guard case .joined(let person) = try CallEvent.decode(name: "participant_joined", data: data) else {
            Issue.record("参加イベントがありません"); return
        }
        #expect(person.video_capable && person.is_video_on && person.is_screen_sharing)
        let old = Data(#"{"participant":{"session_id":"s","user_id":"u","user_name":"n","display_name":"","is_muted":false}}"#.utf8)
        guard case .joined(let older) = try CallEvent.decode(name: "participant_joined", data: old) else {
            Issue.record("参加イベントがありません"); return
        }
        #expect(!older.video_capable && !older.is_video_on && !older.is_screen_sharing)
        let mode = Data(#"{"type":"mode_changed","channel_id":"c","mode":"sfu","epoch":2,"max_participants":50}"#.utf8)
        guard case .modeChanged(let value) = try CallEvent.decode(name: "mode_changed", data: mode) else {
            Issue.record("方式の変更がありません"); return
        }
        #expect(value == "sfu")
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

    @Test("新しい受信報告が届かない回は、連続の数を保つ")
    func pendingReports() {
        var quality = CallLinkQuality()
        _ = quality.push(sample(0, loss: 0))
        _ = quality.push(sample(1, loss: 0.05))
        // 報告の seq が進まない（同じ報告）。
        var stale = sample(2, loss: 0)
        stale.reports = ["r": .init(seq: 1, fractionLost: 0.05)]
        #expect(quality.push(stale) == nil)
        #expect(quality.reading?.pending == true)
        #expect(quality.push(sample(3, loss: 0.05)) == .medium)
    }

    @Test("最小 RTT は直近 3 分の値から取る。経路が変わったら捨てる")
    func minRttWindow() {
        var quality = CallLinkQuality()
        for index in 0..<3 { _ = quality.push(sample(index, loss: 0, rtt: 10)) }
        // 3 分（90 回）より古い 10 ms は使わない
        for index in 3..<103 { _ = quality.push(sample(index, loss: 0, rtt: 170)) }
        #expect(quality.reading?.grade == .good)
        #expect(quality.level == .high)

        var moved = CallLinkQuality()
        var a = sample(0, loss: 0, rtt: 10); a.pathId = "a"
        var b = sample(1, loss: 0, rtt: 10); b.pathId = "a"
        _ = moved.push(a); _ = moved.push(b)
        // 切り替わりを見た回: 切り替え前に旧経路で測った 10 ms は、新しい基準に入れない
        var c = sample(2, loss: 0, rtt: 10); c.pathId = "b"
        _ = moved.push(c)
        #expect(moved.reading?.rttRiseMs == nil)
        // 次の回から、新しい経路の 170 ms を基準にする（160 ms の悪化とはみない）
        var d = sample(3, loss: 0, rtt: 170); d.pathId = "b"
        _ = moved.push(d)
        #expect(moved.reading?.rttRiseMs == 0)
        #expect(moved.reading?.grade == .good)
    }

    @Test("推定と RTT は、使っている候補ペアから読む。古いペアが nominated のまま残っていても使わない")
    func readSelectedPair() {
        func pair(_ available: Double, _ rtt: Double, _ responses: Double, selected: Bool = false) -> CallStatsEntry {
            CallStatsEntry(type: "candidate-pair", values: [
                "nominated": NSNumber(value: true), "state": "succeeded", "selected": NSNumber(value: selected),
                "availableOutgoingBitrate": NSNumber(value: available),
                "currentRoundTripTime": NSNumber(value: rtt), "responsesReceived": NSNumber(value: responses),
            ])
        }
        // キーの昇順では "CP-A"・"CP-B" のあとに "T" を読むが、transport の選択を優先する
        var report: [String: CallStatsEntry] = [
            "CP-A": pair(300_000, 0.17, 4),
            "CP-B": pair(2_000_000, 0.01, 90),
            "T": CallStatsEntry(type: "transport", values: ["selectedCandidatePairId": "CP-A"]),
        ]
        var sample = CallLinkSample.read(report, at: 1_000)
        #expect(sample.pathId == "CP-A")
        #expect(sample.availableOutgoingBitrate == 300_000)
        #expect(sample.rttMs == 170)
        #expect(sample.rtts?["candidate-pair"] == .init(seq: 4, rttMs: 170))
        // `selected` のペアがあっても、transport の選択を優先する（transport はキーの昇順で後に読む）
        report["CP-B"] = pair(2_000_000, 0.01, 90, selected: true)
        sample = CallLinkSample.read(report, at: 1_000)
        #expect(sample.pathId == "CP-A")
        report["T"] = nil
        report["CP-A"] = pair(300_000, 0.17, 4, selected: true)
        report["CP-B"] = pair(2_000_000, 0.01, 90)
        report["V"] = CallStatsEntry(type: "outbound-rtp", values: [
            "kind": "video", "active": NSNumber(value: false), "qualityLimitationReason": "bandwidth"
        ])
        #expect(CallStatsSummary.summarize(report, at: 0, previous: nil).rttMs == 170)
        #expect(CallLinkSample.read(report, at: 0).bandwidthLimited == false)
    }

    @Test("CPU の制限は回線の悪化と数えない。帯域の制限が混ざっていれば悪い")
    func cpuLimitation() {
        var prev = sample(0, loss: 0)
        prev.bytesSent = 0
        var next = sample(1, loss: 0)
        next.bytesSent = 500_000
        next.availableOutgoingBitrate = 500_000
        next.limitation = .cpu
        #expect(CallLinkGrading.grade(prev, next, minRttMs: 50).grade != .bad)
        next.bandwidthLimited = true
        #expect(CallLinkGrading.grade(prev, next, minRttMs: 50).grade == .bad)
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

    @Test("自分のタイルには、いちばん低い段階と、一部の相手だけ止めていることを出す")
    func tileQuality() {
        #expect(CallVideoQuality.summarize(.camera, levels: []) == nil)
        #expect(CallVideoQuality.summarize(.camera, levels: [.high, .medium]) == .level(.medium))
        #expect(CallVideoQuality.summarize(.camera, levels: [.high, .audio]) == .audioSome)
        #expect(CallVideoQuality.summarize(.camera, levels: [.paused, .audio]) == .level(.audio))
        #expect(CallVideoQuality.summarize(.screen, levels: [.paused, .audio]) == .audioSome)
        #expect(CallVideoQuality.summarize(.camera, levels: [.paused])?.hidesPreview == true)
        #expect(CallVideoQuality.summarize(.camera, levels: [.paused, .high])?.hidesPreview == false)
        #expect(CallTileQuality.level(.high).cameraNote == nil)
        #expect(CallTileQuality.audioSome.cameraNote == "回線が不安定な相手には、音声を優先して映像を止めています")
    }

    @Test("reportsReceived がなければ、統計自体のタイムスタンプで受信報告の新しさを見分ける")
    func readStatsWithoutReportsReceived() {
        func report(_ timestampUs: Double) -> [String: CallStatsEntry] {
            ["RI1": CallStatsEntry(type: "remote-inbound-rtp", values: ["fractionLost": NSNumber(value: 0.2)],
                                   timestampUs: timestampUs)]
        }
        let first = CallLinkSample.read(report(1_000_000), at: 1_000)
        let second = CallLinkSample.read(report(3_000_000), at: 3_000)
        #expect(first.reports["RI1"]?.fractionLost == 0.2)
        #expect(first.reports["RI1"]?.seq != second.reports["RI1"]?.seq)
    }

    @Test("video_pause のシグナルから seq・camera・screen を読む")
    func decodeVideoPause() throws {
        let data = Data(#"{"type":"video_pause","seq":4,"camera":true,"screen":false}"#.utf8)
        let signal = try JSONDecoder().decode(CallSignal.self, from: data)
        #expect(signal.seq == 4 && signal.camera == true && signal.screen == false)
    }

    @Test("統計から損失・RTT・送信量・帯域の制限を読む")
    func readStats() {
        let report: [String: CallStatsEntry] = [
            "RI1": CallStatsEntry(type: "remote-inbound-rtp", values: [
                "localId": "OT1", "fractionLost": NSNumber(value: 0.02), "reportsReceived": NSNumber(value: 3),
                "roundTripTime": NSNumber(value: 0.1), "roundTripTimeMeasurements": NSNumber(value: 4),
            ]),
            "OT1": CallStatsEntry(type: "outbound-rtp", values: [
                "kind": "video", "packetsSent": NSNumber(value: 500), "bytesSent": NSNumber(value: 10_000),
                "qualityLimitationReason": "bandwidth",
            ]),
            "CP": CallStatsEntry(type: "candidate-pair", values: [
                "nominated": NSNumber(value: true), "state": "succeeded",
                "availableOutgoingBitrate": NSNumber(value: 300_000), "currentRoundTripTime": NSNumber(value: 0.05),
            ]),
        ]
        let sample = CallLinkSample.read(report, at: 1_000)
        #expect(sample.packetsSent == 500)
        #expect(sample.bytesSent == 10_000)
        #expect(sample.reports["RI1"] == .init(seq: 3, fractionLost: 0.02))
        #expect(sample.rttMs == 100)
        #expect(sample.rtts?["RI1"] == .init(seq: 4, rttMs: 100))
        #expect(sample.limitation == .bandwidth)
        #expect(sample.availableOutgoingBitrate == 300_000)
        // 受信報告がなければ、候補ペアの RTT を使う。
        let pairOnly = CallLinkSample.read(report.filter { $0.key == "CP" }, at: 1_000)
        #expect(pairOnly.rttMs == 50)
        #expect(pairOnly.rtts?["candidate-pair"]?.byValue == true)
    }
}
