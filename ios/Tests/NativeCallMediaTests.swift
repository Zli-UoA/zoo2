import Foundation
import Synchronization
import Testing
@testable import Zoo

// RTCAudioSessionはプロセス共通なので、実WebRTCを使う試験同士だけを直列にする。
@MainActor @Suite("実WebRTCの通話接続", .serialized, .timeLimit(.minutes(1)))
struct NativeCallMediaTests {
    @Test("実際の待機音声エンジンを開始でき、通話終了で入力を解放する")
    func realWaitingInput() async throws {
        let received = Mutex(false)
        let waiting = NativeCallWaitingAudio(onInput: { received.withLock { $0 = true } })
        let media = NativeCallMedia(waitingAudio: waiting)
        defer { media.close() }
        try media.start(sessionID: UUID().uuidString, room: CallRoom(participants: [], max_participants: 6, ice_servers: []),
                        signal: { _, _ in }, failed: { Issue.record("待機中の音声入力が停止しました。") })
        #expect(waiting.isRunning)
        // 開始直後に閉じると、別スレッドの音声コールバックで起きるクラッシュを検出できない。
        let deadline = ContinuousClock.now.advanced(by: .seconds(5))
        while !received.withLock({ $0 }), ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(10)) }
        try #require(received.withLock { $0 }, "待機音声の入力コールバックが実行されました。")
        #expect(waiting.isRunning)
        media.close()
        #expect(!waiting.isRunning)
    }

    @MainActor private final class WaitingAudio: CallWaitingAudio {
        var running = false
        var failure: Error?
        func start(failed: @escaping @MainActor () -> Void) throws {
            if let failure { throw failure }
            running = true
        }
        func stop() { running = false }
    }

    @Test("1人待機の音声入力はCallKitの有効化後だけ稼働し、無効化・終了で停止する", arguments: [false, true])
    func waitingAudioActivation(activateBeforeRoom: Bool) throws {
        let waiting = WaitingAudio()
        let media = NativeCallMedia(waitingAudio: waiting)
        media.systemAudio = true
        defer { media.close() }
        if activateBeforeRoom { try media.setSystemAudioActive(true) }
        #expect(!waiting.running)
        try media.start(sessionID: UUID().uuidString, room: CallRoom(participants: [], max_participants: 6, ice_servers: []),
                        signal: { _, _ in }, failed: {})
        #expect(waiting.running == activateBeforeRoom)
        try media.setSystemAudioActive(true)
        #expect(waiting.running)
        media.mute(true)
        #expect(waiting.running)
        try media.setSystemAudioActive(false)
        #expect(!waiting.running)
        try media.setSystemAudioActive(true)
        #expect(waiting.running)
        media.close()
        #expect(!waiting.running)
        try media.setSystemAudioActive(true)
        #expect(!waiting.running)
    }

    @Test("相手の参加後も交渉中は待機入力を続け、WebRTCの音声入出力開始・終了で切り替える")
    func waitingAudioFollowsParticipants() async throws {
        let waiting = WaitingAudio()
        let media = NativeCallMedia(waitingAudio: waiting)
        media.systemAudio = true
        defer { media.close() }
        let local = "22222222-2222-4222-8222-222222222222"
        let remote = CallParticipant(session_id: "11111111-1111-4111-8111-111111111111", user_id: "相手",
                                     user_name: "相手", display_name: "相手", is_muted: false)
        try media.setSystemAudioActive(true)
        try media.start(sessionID: local, room: CallRoom(participants: [], max_participants: 6, ice_servers: []),
                        signal: { _, _ in }, failed: {})
        #expect(waiting.running)
        try await media.handle(.joined(remote))
        #expect(waiting.running)
        #expect(await media.diagnostics().count == 1)
        let observer = try #require(media.audioObserver)
        observer.changed(true)
        #expect(!waiting.running)
        try await media.handle(.left(remote.id))
        #expect(waiting.running)
        observer.changed(true)
        #expect(waiting.running)
        observer.changed(false)
        #expect(await media.diagnostics().isEmpty)
        media.close()
        observer.changed(false)
        #expect(!waiting.running)
    }

    @Test("CallKit有効化前の最後の退出と終了通知の欠落でも1人待機へ戻る")
    func peerLeavesBeforeAudioActivation() async throws {
        let waiting = WaitingAudio()
        let media = NativeCallMedia(waitingAudio: waiting)
        media.systemAudio = true
        defer { media.close() }
        let local = "22222222-2222-4222-8222-222222222222"
        let remote = CallParticipant(session_id: "11111111-1111-4111-8111-111111111111", user_id: "相手",
                                     user_name: "相手", display_name: "相手", is_muted: false)
        try media.start(sessionID: local, room: CallRoom(participants: [remote], max_participants: 6, ice_servers: []),
                        signal: { _, _ in }, failed: {})
        try await media.handle(.joined(remote))
        let observer = try #require(media.audioObserver)
        observer.changed(true)
        #expect(!waiting.running)
        try await media.handle(.left(remote.id))
        observer.changed(true)
        try media.setSystemAudioActive(true)
        #expect(waiting.running)
    }

    @Test("終了後は旧通話の有効化状態を破棄し、次のCallKit有効化まで入力を始めない")
    func resetsAudioActivationBetweenCalls() async throws {
        let firstWaiting = WaitingAudio(), nextWaiting = WaitingAudio()
        let first = NativeCallMedia(waitingAudio: firstWaiting), next = NativeCallMedia(waitingAudio: nextWaiting)
        var engines = [first, next]
        let client = FakeCallClient()
        client.events = [.room(CallRoom(participants: [], max_participants: 6, ice_servers: []))]
        let calls = CallStore(client: client, userID: "利用者", makeMedia: { engines.removeFirst() }, permission: { true })
        let channel = Channel(id: UUID().uuidString, channel_name: "会話", is_private: false, is_dm: false)
        defer { calls.finish() }
        calls.setSystemAudioActive(true)
        try await waitForCallDelivery(client) { calls.start(channel: channel, systemAudio: true) }
        #expect(firstWaiting.running)
        calls.finish()
        #expect(!firstWaiting.running)
        try await waitForCallDelivery(client) { calls.start(channel: channel, systemAudio: true) }
        #expect(!nextWaiting.running)
        calls.setSystemAudioActive(false)
        #expect(!nextWaiting.running)
        calls.setSystemAudioActive(true)
        #expect(nextWaiting.running)
    }

    @Test("待機入力を開始できない場合は成功扱いにしない")
    func waitingAudioFailure() throws {
        let waiting = WaitingAudio()
        waiting.failure = URLError(.cannotOpenFile)
        let media = NativeCallMedia(waitingAudio: waiting)
        media.systemAudio = true
        defer { media.close() }
        try media.setSystemAudioActive(true)
        #expect(throws: URLError.self) {
            try media.start(sessionID: UUID().uuidString, room: CallRoom(participants: [], max_participants: 6, ice_servers: []),
                            signal: { _, _ in }, failed: {})
        }
        #expect(!waiting.running)
    }

    @MainActor private final class Pair {
        let firstID = "11111111-1111-4111-8111-111111111111"
        let secondID = "22222222-2222-4222-8222-222222222222"
        let first: NativeCallMedia
        let second: NativeCallMedia
        let signals = AsyncStream<(Bool, CallSignal)>.makeStream()
        var delivery: Task<Void, Never>?
        var states: [Bool: CallPeerState] = [:]
        var failure = false
        var offers = 0
        var signalTypes: [String] = []
        var emittedSignals: [(Bool, CallSignal)] = []
        var offerSDPs: [String] = []
        var releaseCandidates: Bool
        let simultaneous: Bool
        var restartSenders: Set<Bool> = []
        var heldSignals: [(Bool, CallSignal)] = []
        var releasedCollision = false
        var dropsFirstRestartAnswer = false
        var droppedRestartAnswer = false
        let video: (first: Bool, second: Bool)
        /// 最初の映像付きオファーの z を、展開できない値に差し替えて届ける。
        var corruptsFirstVideoOffer = false

        init(restart: Bool, simultaneous: Bool = false, video: (first: Bool, second: Bool) = (false, false)) {
            self.video = video
            first = NativeCallMedia(connectionTimeout: .seconds(restart ? 2 : 10), restartTimeout: .seconds(3))
            second = NativeCallMedia(connectionTimeout: .seconds(simultaneous ? 2 : 10), restartTimeout: .seconds(3))
            releaseCandidates = !restart
            self.simultaneous = simultaneous
            first.systemAudio = true
            second.systemAudio = true
            first.videoEnabled = video.first
            second.videoEnabled = video.second
        }

        func start(candidatesBeforeOffer: [CallSignal.Candidate] = []) async throws {
            let participants = [(firstID, video.first), (secondID, video.second)].map {
                CallParticipant(session_id: $0.0, user_id: $0.0, user_name: "テスト", display_name: "テスト", is_muted: false,
                                video_capable: $0.1)
            }
            let room = CallRoom(participants: participants, max_participants: 6, ice_servers: [])
            first.onPeerState = { [weak self] _, state in self?.states[true] = state }
            second.onPeerState = { [weak self] _, state in self?.states[false] = state }
            try first.start(sessionID: firstID, room: room, signal: { [weak self] _, signal in
                self?.emittedSignals.append((true, signal))
                self?.signals.continuation.yield((true, signal))
            }, failed: { [weak self] in self?.failure = true })
            try second.start(sessionID: secondID, room: room, signal: { [weak self] _, signal in
                self?.emittedSignals.append((false, signal))
                self?.signals.continuation.yield((false, signal))
            }, failed: { [weak self] in self?.failure = true })
            for candidate in candidatesBeforeOffer {
                try await second.handle(.signal(firstID, CallSignal(type: "candidate", candidate: candidate)))
            }
            delivery = Task { [weak self] in
                guard let self else { return }
                for await (fromFirst, signal) in signals.stream {
                    do {
                        if fromFirst { signalTypes.append(signal.type) }
                        if fromFirst, signal.type == "offer" {
                            offers += 1
                            offerSDPs.append(signal.sdp ?? "")
                            if offers >= 2 { releaseCandidates = true }
                        }
                        if simultaneous, !releasedCollision {
                            if signal.type == "offer", !fromFirst || offers >= 2 { restartSenders.insert(fromFirst) }
                            if !restartSenders.isEmpty {
                                heldSignals.append((fromFirst, signal))
                                guard restartSenders.count == 2 else { continue }
                                // 両側でsetLocalDescriptionが済むまで配送せず、衝突経路を必ず通す。
                                releasedCollision = true
                                let held = heldSignals
                                heldSignals = []
                                for (sender, pending) in held { try await deliver(sender, pending) }
                                continue
                            }
                        }
                        try await deliver(fromFirst, signal)
                    } catch {
                        if !Task.isCancelled { failure = true; Issue.record(error) }
                        return
                    }
                }
            }
            try await first.handle(.room(room))
            try await second.handle(.room(room))
        }

        private func deliver(_ fromFirst: Bool, _ signal: CallSignal) async throws {
            if dropsFirstRestartAnswer, offers == 2, !fromFirst {
                if signal.type == "answer" { droppedRestartAnswer = true; return }
                if signal.type == "candidate" { return }
            }
            if signal.type == "candidate", !releaseCandidates { return }
            var signal = signal
            if corruptsFirstVideoOffer, fromFirst, signal.type == "offer", signal.z != nil {
                corruptsFirstVideoOffer = false
                signal.z = "bm90LWRlZmxhdGU="
            }
            try await (fromFirst ? second : first).handle(.signal(fromFirst ? firstID : secondID, signal))
        }

        func waitForConnection() async throws {
            let deadline = ContinuousClock.now.advanced(by: .seconds(12))
            while !failure, states.values.filter({ $0 == .connected }).count < 2, ContinuousClock.now < deadline {
                try await Task.sleep(for: .milliseconds(20))
            }
            #expect(!failure)
            #expect(states[true] == .connected && states[false] == .connected)
        }

        func close() {
            delivery?.cancel()
            signals.continuation.finish()
            first.close(); second.close()
        }
    }

    @Test("実PeerConnection同士が接続し、接続状態と経路を診断で確認できる")
    func connect() async throws {
        let pair = Pair(restart: false)
        defer { pair.close() }
        try await pair.start()
        try await pair.waitForConnection()
        #expect(pair.signalTypes.first == "offer")
        let diagnostics = await pair.first.diagnostics()
        #expect(diagnostics.count == 1)
        #expect(diagnostics.first?.state == .connected)
        #expect(diagnostics.first?.stats.candidateType == "host")
        #expect(diagnostics.first?.iceState == "接続済み")
        #expect(diagnostics.first?.stats.inboundKbps == nil)
        #expect(pair.first.microphoneState == "live")
        // 2回目の取得では前回の累計バイト数との差からビットレートを求める。
        try await Task.sleep(for: .milliseconds(200))
        let next = await pair.first.diagnostics()
        #expect(next.first?.stats.inboundKbps != nil)
        #expect(next.first?.stats.outboundKbps != nil)
        pair.first.mute(true)
        #expect(pair.first.microphoneState == "disabled")
    }

    @Test("双方が映像に対応していれば、圧縮した SDP と mids で映像の transceiver を対応付けて接続する")
    func videoNegotiation() async throws {
        let pair = Pair(restart: false, video: (true, true))
        defer { pair.close() }
        try await pair.start()
        try await pair.waitForConnection()
        let offer = try #require(pair.emittedSignals.first { $0.0 && $0.1.type == "offer" }?.1)
        #expect(offer.sdp == nil && offer.z != nil)
        let mids = try #require(offer.mids)
        #expect(mids.isValid)
        let answer = try #require(pair.emittedSignals.first { !$0.0 && $0.1.type == "answer" }?.1)
        #expect(answer.sdp == nil && answer.z != nil && answer.mids == nil)
        // 圧縮した SDP はシグナルの上限に収まり、VP8 だけを使う。
        let sdp = try #require(offer.z.flatMap(CallSdpPacking.unpack))
        #expect(sdp.components(separatedBy: "m=video").count == 3)
        #expect(sdp.contains("VP8/90000") && !sdp.contains("H264/90000"))
        #expect(try offer.json() != .null)
        let firstVideo = try #require(pair.first.remoteVideo(peerID: pair.secondID))
        let secondVideo = try #require(pair.second.remoteVideo(peerID: pair.firstID))
        #expect(firstVideo.camera != nil && firstVideo.screen != nil)
        #expect(secondVideo.camera != nil && secondVideo.screen != nil)
        #expect(pair.first.localCamera == nil)
    }

    @Test("相手が映像に対応していなければ、音声だけでオファーする")
    func audioOnlyPeer() async throws {
        let pair = Pair(restart: false, video: (true, false))
        defer { pair.close() }
        try await pair.start()
        try await pair.waitForConnection()
        let offer = try #require(pair.emittedSignals.first { $0.0 && $0.1.type == "offer" }?.1)
        #expect(offer.sdp != nil && offer.z == nil && offer.mids == nil)
        #expect(pair.first.remoteVideo(peerID: pair.secondID) == nil)
        #expect(pair.second.remoteVideo(peerID: pair.firstID) == nil)
    }

    @Test("映像付きのオファーを展開できない相手は video_declined を返し、音声だけでつなぎ直す")
    func declinedVideo() async throws {
        let pair = Pair(restart: false, video: (true, true))
        pair.corruptsFirstVideoOffer = true
        defer { pair.close() }
        try await pair.start()
        try await pair.waitForConnection()
        #expect(pair.emittedSignals.contains { !$0.0 && $0.1.type == "video_declined" })
        let offers = pair.emittedSignals.filter { $0.0 && $0.1.type == "offer" }.map(\.1)
        #expect(offers.count == 2)
        #expect(offers.last?.sdp != nil && offers.last?.z == nil)
        #expect(pair.first.remoteVideo(peerID: pair.secondID) == nil)
    }

    @Test("相手のSDPと一致しないICE候補が届いても接続でき、通話を続けられる")
    func rejectedCandidateDoesNotEndCall() async throws {
        let pair = Pair(restart: false)
        defer { pair.close() }
        let rejected = CallSignal.Candidate(candidate: "candidate:1 1 udp 2122260223 192.0.2.1 50000 typ host",
                                            sdpMid: "unknown", sdpMLineIndex: 0)
        let end = CallSignal.Candidate(candidate: "", sdpMid: nil, sdpMLineIndex: nil)
        try await pair.start(candidatesBeforeOffer: [end, rejected])
        try await pair.waitForConnection()
        try await pair.second.handle(.signal(pair.firstID, CallSignal(type: "candidate", candidate: rejected)))
        try await pair.second.handle(.signal(pair.firstID, CallSignal(type: "candidate", candidate: end)))
        #expect(pair.states[false] == .connected)
        #expect(!pair.failure)
    }

    @Test("最初のICE候補を失っても再交渉し、候補より先に新offerを送る")
    func restartAfterLostCandidates() async throws {
        let pair = Pair(restart: true)
        defer { pair.close() }
        try await pair.start()
        try await pair.waitForConnection()
        #expect(pair.offers >= 2)
        let sdps = pair.offerSDPs.compactMap { sdp in sdp.components(separatedBy: "\n").first { $0.hasPrefix("a=ice-ufrag:") } }
        #expect(Set(sdps).count >= 2)
        let sent = pair.emittedSignals.filter { $0.0 }.map { $0.1 }
        let offers = sent.indices.filter { sent[$0].type == "offer" }
        try #require(offers.count >= 2)
        let restart = offers[1]
        let ufrag = try #require(sent[restart].sdp?.components(separatedBy: "\n")
            .first { $0.hasPrefix("a=ice-ufrag:") }?.dropFirst("a=ice-ufrag:".count).trimmingCharacters(in: .whitespacesAndNewlines))
        let candidate = try #require(sent.firstIndex { $0.type == "candidate" && $0.candidate?.candidate.contains("ufrag " + ufrag) == true })
        #expect(restart < candidate)
    }

    @Test("最初のICE再起動の応答を失っても同じofferの再送で接続できる")
    func retriesUnansweredRestart() async throws {
        let pair = Pair(restart: true)
        pair.dropsFirstRestartAnswer = true
        defer { pair.close() }
        try await pair.start()
        try await pair.waitForConnection()
        try #require(pair.offerSDPs.count >= 3)
        #expect(pair.droppedRestartAnswer)
        #expect(pair.offerSDPs[1] == pair.offerSDPs[2])
        #expect(!pair.failure)
    }

    @Test("両端が同時にICE再接続してもoffer衝突から復帰する")
    func simultaneousRestart() async throws {
        let pair = Pair(restart: true, simultaneous: true)
        defer { pair.close() }
        try await pair.start()
        try await pair.waitForConnection()
        #expect(pair.restartSenders.count == 2 && pair.releasedCollision)
    }

    @Test("相手が応答しない場合は接続期限で失敗し、終了時に診断を破棄する")
    func unansweredPeerTimesOut() async throws {
        let media = NativeCallMedia(connectionTimeout: .milliseconds(30))
        media.systemAudio = true
        defer { media.close() }
        let remote = CallParticipant(session_id: "22222222-2222-4222-8222-222222222222", user_id: "other",
                                     user_name: "相手", display_name: "相手", is_muted: false)
        let room = CallRoom(participants: [remote], max_participants: 6, ice_servers: [])
        var failed = false
        try media.start(sessionID: "11111111-1111-4111-8111-111111111111", room: room, signal: { _, _ in }, failed: { failed = true })
        try await media.handle(.room(room))
        let deadline = ContinuousClock.now.advanced(by: .seconds(3))
        while !failed, ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(10)) }
        #expect(failed)
        media.close()
        #expect(await media.diagnostics().isEmpty)
    }
}

@Suite("通話の通信状況の集計")
struct CallStatsSummaryTests {
    private func entry(_ type: String, _ values: [String: Any]) -> CallStatsEntry {
        CallStatsEntry(type: type, values: values)
    }

    private func report(received: Int, sent: Int, local: String = "host", remote: String = "host",
                        rtt: Double? = 0.05) -> [String: CallStatsEntry] {
        var pair: [String: Any] = ["localCandidateId": "L", "remoteCandidateId": "R"]
        if let rtt { pair["currentRoundTripTime"] = rtt }
        return [
            "T": entry("transport", ["selectedCandidatePairId": "P"]),
            "P": entry("candidate-pair", pair),
            "L": entry("local-candidate", ["candidateType": local]),
            "R": entry("remote-candidate", ["candidateType": remote]),
            "I": entry("inbound-rtp", ["kind": "audio", "packetsReceived": 90, "packetsLost": 10,
                                       "jitter": 0.02, "bytesReceived": received]),
            "O": entry("outbound-rtp", ["kind": "audio", "bytesSent": sent]),
        ]
    }

    @Test("使用中の候補ペアから遅延・経路、受信統計からロス率とジッタを求める")
    func summarize() {
        let summary = CallStatsSummary.summarize(report(received: 1000, sent: 500), at: 1, previous: nil)
        #expect(summary.rttMs == 50)
        #expect(summary.candidateType == "host")
        #expect(summary.lossRatio == 0.1)
        #expect(summary.jitterMs == 20)
        #expect(summary.inboundKbps == nil)
        #expect(summary.outboundKbps == nil)
        #expect(summary.sample == CallStatsSample(at: 1, bytesReceived: 1000, bytesSent: 500))
    }

    @Test("前回の累計バイト数との差からkbpsを求め、減少や時間差なしでは求めない")
    func bitrate() {
        let first = CallStatsSummary.summarize(report(received: 0, sent: 0), at: 0, previous: nil)
        let second = CallStatsSummary.summarize(report(received: 25000, sent: 12500), at: 2, previous: first.sample)
        #expect(second.inboundKbps == 100)
        #expect(second.outboundKbps == 50)
        let reset = CallStatsSummary.summarize(report(received: 10, sent: 10), at: 4, previous: second.sample)
        #expect(reset.inboundKbps == nil)
        let sameTime = CallStatsSummary.summarize(report(received: 30000, sent: 15000), at: 2, previous: second.sample)
        #expect(sameTime.inboundKbps == nil)
    }

    @Test("どちらかの候補が中継なら経路をrelayとする", arguments: [["relay", "host"], ["host", "relay"], ["srflx", "relay"]])
    func relayRoute(candidates: [String]) {
        let stats = report(received: 0, sent: 0, local: candidates[0], remote: candidates[1])
        let summary = CallStatsSummary.summarize(stats, at: 0, previous: nil)
        #expect(summary.candidateType == "relay")
    }

    @Test("候補ペアに遅延がなければremote-inbound-rtpの往復時間を使う")
    func rttFallback() {
        var stats = report(received: 0, sent: 0, rtt: nil)
        stats["RI"] = entry("remote-inbound-rtp", ["roundTripTime": 0.2])
        #expect(CallStatsSummary.summarize(stats, at: 0, previous: nil).rttMs == 200)
        stats["P"] = entry("candidate-pair", ["localCandidateId": "L", "remoteCandidateId": "R", "currentRoundTripTime": 0.03])
        #expect(CallStatsSummary.summarize(stats, at: 0, previous: nil).rttMs == 30)
    }

    @Test("選択されていない候補ペアは集計しない")
    func ignoresUnselectedPair() {
        var stats = report(received: 0, sent: 0)
        stats["Q"] = entry("candidate-pair", ["localCandidateId": "X", "currentRoundTripTime": 0.9])
        stats["X"] = entry("local-candidate", ["candidateType": "relay"])
        let summary = CallStatsSummary.summarize(stats, at: 0, previous: nil)
        #expect(summary.rttMs == 50)
        #expect(summary.candidateType == "host")
    }

    @Test("transportがない場合はselectedのペアを使い、統計が空なら値なしとする")
    func selectedFlagFallbackAndEmpty() {
        var stats = report(received: 0, sent: 0)
        stats["T"] = nil
        stats["P"] = entry("candidate-pair", ["localCandidateId": "L", "remoteCandidateId": "R",
                                              "currentRoundTripTime": 0.1, "selected": true])
        #expect(CallStatsSummary.summarize(stats, at: 0, previous: nil).rttMs == 100)
        let empty = CallStatsSummary.summarize([:], at: 0, previous: nil)
        #expect(empty.rttMs == nil && empty.lossRatio == nil && empty.jitterMs == nil && empty.candidateType == nil)
        #expect(empty.quality == .unknown)
    }

    @Test("負のパケットロスは0として扱う")
    func negativeLoss() {
        var stats = report(received: 0, sent: 0)
        stats["I"] = entry("inbound-rtp", ["kind": "audio", "packetsReceived": 100, "packetsLost": -3])
        #expect(CallStatsSummary.summarize(stats, at: 0, previous: nil).lossRatio == 0)
    }

    @Test("Webと同じ閾値で品質を判定する")
    func quality() {
        #expect(CallQuality(rttMs: nil, lossRatio: nil) == .unknown)
        #expect(CallQuality(rttMs: 100, lossRatio: 0.01) == .good)
        #expect(CallQuality(rttMs: 150, lossRatio: 0.03) == .good)
        #expect(CallQuality(rttMs: 151, lossRatio: nil) == .fair)
        #expect(CallQuality(rttMs: nil, lossRatio: 0.031) == .fair)
        #expect(CallQuality(rttMs: 401, lossRatio: 0) == .poor)
        #expect(CallQuality(rttMs: 0, lossRatio: 0.11) == .poor)
        #expect(CallQuality.unknown.label == "計測中")
    }

    @Test("Webと同じ表記で整形する")
    func format() {
        #expect(CallDiagnosticsFormat.ms(nil) == "-")
        #expect(CallDiagnosticsFormat.ms(49.6) == "50 ms")
        #expect(CallDiagnosticsFormat.percent(0.1) == "10.0%")
        #expect(CallDiagnosticsFormat.kbps(99.6) == "100 kbps")
        let now = Date(timeIntervalSince1970: 100)
        #expect(CallDiagnosticsFormat.heartbeat(lastSuccess: nil, now: now) == "-")
        #expect(CallDiagnosticsFormat.heartbeat(lastSuccess: now.addingTimeInterval(-4), now: now) == "4s")
        #expect(CallDiagnosticsFormat.heartbeat(lastSuccess: now.addingTimeInterval(1), now: now) == "0s")
    }
}
