import Foundation

// mesh 通話のカメラと画面共有（docs/calls.md「ビデオと画面共有」）。
// Web の `lib/call/rtc-video.ts`・`media-quality.ts` と同じシグナル・段階・表を使う。

enum CallVideoSlot: String, CaseIterable, Sendable {
    case camera, screen
}

/// オファーに添える 2 本の映像の transceiver の mid。アンサー側はこれで対応付ける。
struct CallVideoMids: Codable, Equatable, Sendable {
    let camera: String
    let screen: String

    var isValid: Bool { !camera.isEmpty && !screen.isEmpty && camera != screen }
}

/// 映像に対応した相手どうしの offer・answer の SDP を、`deflate-raw`＋base64 で縮める（シグナルの `z`）。
/// Apple の `zlib` 形式（`NSData.CompressionAlgorithm.zlib`）は、ヘッダーのない raw deflate（RFC 1951）で、
/// ブラウザーの `CompressionStream("deflate-raw")` と同じ形。
enum CallSdpPacking {
    /// バックエンドが受け付けるシグナルの JSON の上限（`MAX_SIGNAL_PAYLOAD_SIZE`）。
    static let maxSignalBytes = 6_500
    /// 展開した SDP の上限。音声と映像 2 本の SDP は 5 KB ほど。
    static let maxSdpBytes = 65_536

    static func pack(_ sdp: String) -> String? {
        guard let compressed = try? (Data(sdp.utf8) as NSData).compressed(using: .zlib) else { return nil }
        return (compressed as Data).base64EncodedString()
    }

    static func unpack(_ packed: String) -> String? {
        guard let data = Data(base64Encoded: packed), data.count <= maxSignalBytes,
              let plain = try? (data as NSData).decompressed(using: .zlib),
              plain.length <= maxSdpBytes else { return nil }
        return String(data: plain as Data, encoding: .utf8)
    }

    /// この端末で映像を送受信できるか。`GET /call/stream?video=1` の申告と、送受信で同じ値を使う。
    /// Web の `probeMeshVideo` と同じく、圧縮と展開が実際に往復することを確かめる。
    static let isAvailable: Bool = {
        let sample = "v=0\r\no=- 0 0 IN IP4 127.0.0.1\r\n"
        return pack(sample).flatMap(unpack) == sample
    }()

    /// SDP の `o=` 行のセッション ID。相手が接続を作り直した（新しいオファー）かを見分ける。
    static func origin(_ sdp: String) -> String? {
        for line in sdp.split(whereSeparator: \.isNewline) where line.hasPrefix("o=") {
            let fields = line.dropFirst(2).split(separator: " ")
            return fields.count > 1 ? String(fields[1]) : nil
        }
        return nil
    }
}

/// 相手へ送る映像の段階。`high`〜`paused` が画質の段階で、`audio` は音声を守るために映像を止める（音声の保護）。
enum CallQualityLevel: Int, Comparable, CaseIterable, Sendable {
    case high, medium, low, paused, audio

    static func < (lhs: Self, rhs: Self) -> Bool { lhs.rawValue < rhs.rawValue }

    /// 低い方（`rawValue` の大きい方）。
    func lower(_ other: Self) -> Self { max(self, other) }
}

struct CallVideoEncoding: Equatable, Sendable {
    let active: Bool
    let scaleResolutionDownBy: Double
    let maxFramerate: Int
    let maxBitrate: Int
}

/// 自分のタイルに出す段階。一部の相手だけ音声の保護で止めているときは `audioSome`。
enum CallTileQuality: Equatable, Sendable {
    case level(CallQualityLevel)
    case audioSome
    case pausedAll

    var hidesPreview: Bool { self == .pausedAll || self == .level(.audio) }

    /// 自分のカメラのタイルに出す文言（Web の `call.quality*`）。`high` では出さない。
    var cameraNote: String? {
        switch self {
        case .pausedAll: "回線の回復を待っています。カメラ映像は誰にも送信していません。"
        case .level(.high): nil
        case .level(.medium): "映像の画質を下げて送っています"
        case .level(.low): "映像の画質を大きく下げて送っています"
        case .level(.paused): "回線が不安定な相手へのカメラ映像を止めています"
        case .level(.audio): "回線が不安定なため、音声を優先して映像を止めています"
        case .audioSome: "回線が不安定な相手には、音声を優先して映像を止めています"
        }
    }
}

enum CallVideoQuality {
    static let pollInterval: Duration = .seconds(2)
    /// CPU が足りないと見たら、この間は全員の送信を抑えたままにする。
    static let cpuHold: TimeInterval = 30
    /// これ以上の相手には、どのピアも `medium` までにする（エンコードは相手の数だけ動く）。
    static let crowdPeers = 3
    /// 回線が悪いときの Opus の上限（bps）。Android の音声ビットレートと同じ値。
    static let reducedAudioBitrate = 1 << 14

    static let encodings: [CallVideoSlot: [CallQualityLevel: CallVideoEncoding]] = [
        .camera: [
            .high: CallVideoEncoding(active: true, scaleResolutionDownBy: 1, maxFramerate: 15, maxBitrate: 400_000),
            .medium: CallVideoEncoding(active: true, scaleResolutionDownBy: 2, maxFramerate: 12, maxBitrate: 200_000),
            .low: CallVideoEncoding(active: true, scaleResolutionDownBy: 4, maxFramerate: 8, maxBitrate: 100_000),
            .paused: CallVideoEncoding(active: false, scaleResolutionDownBy: 4, maxFramerate: 8, maxBitrate: 100_000),
            .audio: CallVideoEncoding(active: false, scaleResolutionDownBy: 4, maxFramerate: 8, maxBitrate: 100_000),
        ],
        // 画面共有は解像度を保ち（文字を読めるように）、先にコマ数を下げる。
        .screen: [
            .high: CallVideoEncoding(active: true, scaleResolutionDownBy: 1, maxFramerate: 15, maxBitrate: 1_500_000),
            .medium: CallVideoEncoding(active: true, scaleResolutionDownBy: 1.5, maxFramerate: 5, maxBitrate: 800_000),
            .low: CallVideoEncoding(active: true, scaleResolutionDownBy: 1.5, maxFramerate: 2, maxBitrate: 400_000),
            .paused: CallVideoEncoding(active: true, scaleResolutionDownBy: 2, maxFramerate: 1, maxBitrate: 200_000),
            // 画面共有を止めるのは音声の保護だけ。
            .audio: CallVideoEncoding(active: false, scaleResolutionDownBy: 2, maxFramerate: 1, maxBitrate: 200_000),
        ],
    ]

    /// 実際に送る段階。回線の段階を、相手の数と CPU の上限で抑える。
    static func effectiveLevel(_ level: CallQualityLevel, peerCount: Int, cpuLimited: Bool = false) -> CallQualityLevel {
        var effective = level
        if peerCount >= crowdPeers { effective = effective.lower(.medium) }
        if cpuLimited { effective = effective.lower(peerCount >= crowdPeers ? .low : .medium) }
        return effective
    }

    static func encoding(_ slot: CallVideoSlot, level: CallQualityLevel, peerCount: Int,
                         cpuLimited: Bool = false) -> CallVideoEncoding {
        encodings[slot]![effectiveLevel(level, peerCount: peerCount, cpuLimited: cpuLimited)]!
    }

    /// 自分のタイルの表示。相手ごとに実際に設定できた段階のうち、いちばん低いもの。
    static func summarize(_ slot: CallVideoSlot, levels: [CallQualityLevel]) -> CallTileQuality? {
        guard let worst = levels.max() else { return nil }
        if slot == .camera, levels.allSatisfy({ $0 == .paused }) { return .pausedAll }
        guard worst == .audio else { return .level(worst) }
        // その種類の映像がまだ届いている相手がいるときだけ `audioSome`（`paused` のカメラは届いていない）。
        return levels.contains { encodings[slot]![$0]!.active } ? .audioSome : .level(.audio)
    }
}

/// 1 回のポーリングで読んだ、ある相手への送信の統計（Web の `LinkSample`）。
struct CallLinkSample: Equatable, Sendable {
    struct Report: Equatable, Sendable {
        let seq: Double
        let fractionLost: Double
    }

    struct Rtt: Equatable, Sendable {
        let seq: Double
        let rttMs: Double
        var byValue = false
    }

    enum Limitation: Equatable, Sendable { case none, bandwidth, cpu, other }

    /// 時刻（ms、単調増加）。
    var at: Double
    var packetsSent: Double = 0
    var rttMs: Double?
    var availableOutgoingBitrate: Double?
    var bytesSent: Double = 0
    var reports: [String: Report] = [:]
    /// 受信報告ごとの最新の RTT。`nil` は手で作った試験用の値（`rttMs` を使う）。
    var rtts: [String: Rtt]?
    var limitation: Limitation?
    /// どれかの映像が帯域で抑えられている（`limitation` が cpu のときも）。`nil` は手で作った試験用の値（`limitation` を使う）。
    var bandwidthLimited: Bool?
    /// 使っている候補ペアの ID。変わったら経路が変わった（ICE restart・中継への切り替え）。
    /// transport の `selectedCandidatePairId`、なければ `selected` のペア、なければ最後の nominated のペア。
    var pathId: String?

    /// `RTCPeerConnection.statistics` の値から作る。統計 ID をキーにした辞書。
    static func read(_ report: [String: CallStatsEntry], at: Double) -> CallLinkSample {
        var sample = CallLinkSample(at: at)
        var remoteRtt: Double?
        var pairRtt: Double?
        var pairSeq: Double?
        var rtts: [String: Rtt] = [:]
        var bandwidthLimited = false
        // 使っているペア: transport の選択、なければ `selected` のペア、なければ最後の nominated のペア
        var transportPairId: String?
        var selectedPairId: String?
        var nominatedPairId: String?
        for (id, entry) in report.sorted(by: { $0.key < $1.key }) {
            let v = entry.values
            switch entry.type {
            case "remote-inbound-rtp":
                if let localID = v["localId"] as? String, let sent = number(report[localID]?.values["packetsSent"]) {
                    sample.packetsSent += sent
                }
                if let lost = number(v["fractionLost"]),
                   let seq = number(v["reportsReceived"]) ?? entry.timestampUs {
                    sample.reports[id] = Report(seq: seq, fractionLost: lost)
                }
                if let rtt = number(v["roundTripTime"]) {
                    let ms = rtt * 1000
                    remoteRtt = max(remoteRtt ?? ms, ms)
                    if let seq = number(v["roundTripTimeMeasurements"]) ?? number(v["reportsReceived"]) ?? entry.timestampUs {
                        rtts[id] = Rtt(seq: seq, rttMs: ms)
                    }
                }
            case "outbound-rtp":
                sample.bytesSent += number(v["bytesSent"]) ?? 0
                guard v["kind"] as? String == "video", (v["active"] as? NSNumber)?.boolValue != false else { continue }
                let reason = v["qualityLimitationReason"] as? String
                if reason == "bandwidth" { bandwidthLimited = true }
                if reason == "cpu" { sample.limitation = .cpu }
                else if reason == "bandwidth", sample.limitation != .cpu { sample.limitation = .bandwidth }
                else if sample.limitation == nil, let reason { sample.limitation = reason == "none" ? Limitation.none : .other }
            case "transport":
                if transportPairId == nil, let pair = v["selectedCandidatePairId"] as? String { transportPairId = pair }
            case "candidate-pair":
                if selectedPairId == nil, flag(v["selected"]) { selectedPairId = id }
                if flag(v["nominated"]) && v["state"] as? String == "succeeded" { nominatedPairId = id }
            default: break
            }
        }
        // 走査の順（キーの昇順）にかかわらず先にペアを 1 つに決め、推定・RTT はそのペアからまとめて読む。
        // 経路が変わったあとも、古いペアが nominated・succeeded のまま残ることがある
        let pathId = transportPairId ?? selectedPairId ?? nominatedPairId
        if let pathId, let pair = report[pathId]?.values {
            if let available = number(pair["availableOutgoingBitrate"]) { sample.availableOutgoingBitrate = available }
            if let rtt = number(pair["currentRoundTripTime"]) {
                pairRtt = rtt * 1000
                pairSeq = number(pair["responsesReceived"])
            }
        }
        // 受信報告の RTT がないときだけ、候補ペアの RTT を使う（STUN の応答が増えたときだけ新しい測定）。
        if rtts.isEmpty, let pairRtt {
            rtts["candidate-pair"] = pairSeq.map { Rtt(seq: $0, rttMs: pairRtt) } ?? Rtt(seq: 0, rttMs: pairRtt, byValue: true)
        }
        sample.rttMs = remoteRtt ?? pairRtt
        sample.rtts = rtts.isEmpty ? nil : rtts
        sample.bandwidthLimited = bandwidthLimited
        sample.pathId = pathId
        return sample
    }

    private static func number(_ value: Any?) -> Double? {
        if let value = value as? NSNumber { return value.doubleValue }
        if let value = value as? Double { return value }
        if let value = value as? Int { return Double(value) }
        return nil
    }

    private static func flag(_ value: Any?) -> Bool {
        if let value = value as? NSNumber { return value.boolValue }
        return value as? Bool ?? false
    }
}

enum CallLinkGrade: Equatable, Sendable { case good, ok, bad, severe }

struct CallLinkReading: Equatable, Sendable {
    var grade: CallLinkGrade
    var lossRatio: Double?
    var lossPending: Bool
    var pending: Bool
    var observed: Bool
    var severeEvidence: Bool
    var rttRiseMs: Double?
    var cpuLimited: Bool
}

enum CallLinkGrading {
    static let lossBad = 0.03
    static let lossSevere = 0.1
    static let rttRiseBadMs = 150.0
    static let rttRiseSevereMs = 400.0
    static let lossGood = 0.015
    static let rttRiseGoodMs = 75.0

    /// 前回のポーリングから新しく測られた RTT のうち最大のもの。新しい測定がなければ nil。
    static func freshRtt(_ prev: CallLinkSample?, _ next: CallLinkSample) -> Double? {
        guard let rtts = next.rtts else { return next.rttMs }
        var rtt: Double?
        for (id, r) in rtts {
            if let before = prev?.rtts?[id], r.byValue ? r.rttMs == before.rttMs : r.seq <= before.seq { continue }
            rtt = max(rtt ?? r.rttMs, r.rttMs)
        }
        return rtt
    }

    /// 前回から新しく届いた受信報告の `fractionLost` の平均。`.some(nil)` は新しい報告がない、`nil` は損失を出さない。
    private static func reportedLoss(_ prev: CallLinkSample, _ next: CallLinkSample) -> Double?? {
        guard !next.reports.isEmpty else { return nil }
        let fresh = next.reports.filter { id, report in
            guard let before = prev.reports[id] else { return false }
            return report.seq > before.seq
        }
        guard !fresh.isEmpty else { return .some(nil) }
        return fresh.values.reduce(0) { $0 + $1.fractionLost } / Double(fresh.count)
    }

    static func grade(_ prev: CallLinkSample, _ next: CallLinkSample, minRttMs: Double?) -> CallLinkReading {
        let sent = next.packetsSent - prev.packetsSent
        let fromReports = reportedLoss(prev, next)
        let lossRatio: Double? = sent < 20 ? nil : (fromReports ?? nil)
        let rtt = freshRtt(prev, next)
        let rttRise = rtt.flatMap { rtt in minRttMs.map { max(0, rtt - $0) } }
        let seconds = (next.at - prev.at) / 1000
        let sendingBps = seconds > 0 ? (next.bytesSent - prev.bytesSent) * 8 / seconds : 0
        // CPU で抑えられているのは端末の問題で、回線の悪化としては数えない
        let bandwidth = next.bandwidthLimited ?? (next.limitation == .bandwidth)
        let limitedByNetwork = bandwidth || (next.limitation != CallLinkSample.Limitation.none && next.limitation != .cpu)
        let starved = limitedByNetwork && sendingBps > 0 &&
            (next.availableOutgoingBitrate.map { $0 < sendingBps * 0.8 } ?? false)
        let loss = lossRatio ?? 0
        let rise = rttRise ?? 0
        let grade: CallLinkGrade
        if loss >= lossSevere || rise >= rttRiseSevereMs { grade = .severe }
        else if loss >= lossBad || rise >= rttRiseBadMs || bandwidth || starved { grade = .bad }
        else if loss < lossGood && rise < rttRiseGoodMs { grade = .good }
        else { grade = .ok }
        let lossPending: Bool
        let lossFresh: Bool
        if sent >= 20, case .some(let value) = fromReports {
            lossPending = value == nil
            lossFresh = value != nil
        } else { lossPending = false; lossFresh = false }
        let rttPending = next.rtts != nil && rtt == nil
        return CallLinkReading(
            grade: grade, lossRatio: lossRatio, lossPending: lossPending,
            pending: (grade == .good || grade == .ok) && (lossPending || (rttPending && !lossFresh)),
            observed: lossFresh || rtt != nil,
            severeEvidence: (lossRatio ?? 0) >= lossSevere || (next.rtts != nil && rise >= rttRiseSevereMs),
            rttRiseMs: rttRise, cpuLimited: next.limitation == .cpu)
    }
}

/// 1 人の相手との回線の段階（Web の `LinkQuality`）。悪い判定が 2 回続いたら 1 段下げ、良い判定が続いたら 1 段上げる。
/// とても悪い判定が 3 回続いたら、その相手への映像を止める（音声の保護）。
struct CallLinkQuality: Sendable {
    private static let downSamples = 2
    private static let upSamples = 5
    private static let maxUpSamples = 40
    private static let failedUpWindow = 3
    private static let guardSamples = 3
    private static let releaseSamples = 5
    private static let maxReleaseSamples = 40
    private static let failedReleaseWindow = 15

    private(set) var level: CallQualityLevel = .high
    private(set) var audioOnly = false
    private(set) var reading: CallLinkReading?
    private var prev: CallLinkSample?
    /// 最小 RTT は直近 3 分の値から取る（Web の `MIN_RTT_WINDOW_MS`）。経路が変わったら捨てる。
    private static let minRttWindowMs: Double = 180_000
    private var rttWindow: [(at: Double, rttMs: Double)] = []
    private var pathId: String?
    private var badRun = 0
    private var goodRun = 0
    private var upSamples = Self.upSamples
    private var sinceUp = Int.max / 2
    private var severeRun = 0
    private var calmRun = 0
    private var releaseSamples = Self.releaseSamples
    private var sinceRelease = Int.max / 2

    var sendLevel: CallQualityLevel { audioOnly ? .audio : level }

    /// サンプルを読む。送る段階が変わったら、新しい段階を返す。
    mutating func push(_ sample: CallLinkSample) -> CallQualityLevel? {
        let prev = self.prev
        self.prev = sample
        // 新しい経路には、その経路の普段の RTT がある。切り替わりを見た回の RTT は、切り替え前に旧経路で
        // 測ったものかもしれないので基準に入れず、次の測定から新しい基準を作る（報告番号の基準は `prev` に残る）
        var switched = false
        if let path = sample.pathId {
            if let old = pathId, old != path {
                rttWindow.removeAll()
                switched = true
            }
            pathId = path
        }
        if !switched, let rtt = CallLinkGrading.freshRtt(prev, sample) { rttWindow.append((at: sample.at, rttMs: rtt)) }
        rttWindow.removeAll { $0.at < sample.at - Self.minRttWindowMs }
        let minRttMs = rttWindow.map { $0.rttMs }.min()
        guard let prev else { return nil }
        let reading = CallLinkGrading.grade(prev, sample, minRttMs: minRttMs)
        self.reading = reading
        sinceUp += 1
        let before = sendLevel
        applyGuard(reading)
        if reading.grade == .bad || reading.grade == .severe {
            goodRun = 0
            badRun += 1
            if badRun >= Self.downSamples {
                badRun = 0
                // 「悪い」では少し映像を残し、とても悪いときだけカメラを止める。
                level = Self.step(level, down: true, floor: reading.grade == .severe ? .paused : .low)
                if level != before, sinceUp <= Self.failedUpWindow { upSamples = min(Self.maxUpSamples, upSamples * 2) }
            }
        } else if reading.pending {
            // 新しい受信報告がない回は、悪い連続も良い連続も切らない。
        } else {
            badRun = 0
            goodRun = reading.grade == .good ? goodRun + 1 : 0
            if audioOnly {
                goodRun = 0
            } else if goodRun >= upSamples, level != .high {
                goodRun = 0
                level = Self.step(level, down: false)
                sinceUp = 0
            } else if goodRun >= Self.maxUpSamples {
                upSamples = Self.upSamples
            }
        }
        return sendLevel == before ? nil : sendLevel
    }

    private mutating func applyGuard(_ reading: CallLinkReading) {
        sinceRelease += 1
        if reading.grade == .severe, !reading.severeEvidence {
            calmRun = 0
        } else if reading.grade == .severe {
            calmRun = 0
            severeRun += 1
            if !audioOnly, severeRun >= Self.guardSamples {
                audioOnly = true
                severeRun = 0
                level = .paused
                goodRun = 0
                if sinceRelease <= Self.failedReleaseWindow {
                    releaseSamples = min(Self.maxReleaseSamples, releaseSamples * 2)
                }
            }
        } else if reading.pending {
            // 新しい受信報告がない回は、どちらの連続も保つ。
        } else {
            if reading.grade != .bad || reading.observed { severeRun = 0 }
            calmRun = reading.grade == .good ? calmRun + 1 : 0
            if audioOnly, calmRun >= releaseSamples {
                audioOnly = false
                calmRun = 0
                sinceRelease = 0
            } else if !audioOnly, calmRun >= Self.maxReleaseSamples {
                releaseSamples = Self.releaseSamples
            }
        }
    }

    private static func step(_ level: CallQualityLevel, down: Bool, floor: CallQualityLevel = .paused) -> CallQualityLevel {
        let next = min(CallQualityLevel.paused.rawValue, max(0, level.rawValue + (down ? 1 : -1)))
        // 下げるときは `floor` より下げず、すでに下にある段階を上げることもしない。
        if down, next > floor.rawValue { return CallQualityLevel(rawValue: max(level.rawValue, floor.rawValue))! }
        return CallQualityLevel(rawValue: next)!
    }
}
