import Foundation

enum CallPeerState: String, Sendable {
    case connecting, connected, reconnecting, failed

    var label: String {
        switch self {
        case .connecting: "音声を接続中"
        case .connected: "通話中"
        case .reconnecting: "音声を再接続中"
        case .failed: "音声の接続に失敗"
        }
    }
}

struct CallPeerDiagnostics: Identifiable, Sendable {
    let id: String
    let state: CallPeerState
    let iceState: String
    let stats: CallStatsSummary
}

/// 通話品質の大まかな判定。Web の `assessQuality` と同じ閾値を使う。
enum CallQuality: Sendable, Equatable {
    case good, fair, poor, unknown

    init(rttMs: Double?, lossRatio: Double?) {
        if rttMs == nil, lossRatio == nil { self = .unknown; return }
        let rtt = rttMs ?? 0
        let loss = lossRatio ?? 0
        if rtt > 400 || loss > 0.1 { self = .poor }
        else if rtt > 150 || loss > 0.03 { self = .fair }
        else { self = .good }
    }

    var label: String {
        switch self {
        case .good: "良好"
        case .fair: "やや不安定"
        case .poor: "不安定"
        case .unknown: "計測中"
        }
    }
}

/// ビットレートの計算に使う前回の累計バイト数。`at` は単調増加する時刻（秒）。
struct CallStatsSample: Sendable, Equatable {
    let at: TimeInterval
    let bytesReceived: UInt64
    let bytesSent: UInt64
}

/// WebRTC の統計 1 件。値は libwebrtc の `RTCStatistics.values` をそのまま受け取る。
struct CallStatsEntry {
    let type: String
    let values: [String: Any]
    /// 統計自体のタイムスタンプ（`RTCStatistics.timestamp_us`）。受信報告の新しさを見分ける。
    var timestampUs: Double? = nil
}

/// 統計レポートから取り出した表示用の値。IP アドレス・候補の文字列・SDP は保持しない。
struct CallStatsSummary: Sendable, Equatable {
    /// 往復遅延 (ms)
    var rttMs: Double?
    /// 受信パケットロス率 (0-1)
    var lossRatio: Double?
    /// 受信ジッタ (ms)
    var jitterMs: Double?
    var inboundKbps: Double?
    var outboundKbps: Double?
    /// 使用中の経路: host / srflx / prflx / relay
    var candidateType: String?
    var sample: CallStatsSample

    var quality: CallQuality { CallQuality(rttMs: rttMs, lossRatio: lossRatio) }

    static func empty(at: TimeInterval) -> CallStatsSummary {
        CallStatsSummary(sample: CallStatsSample(at: at, bytesReceived: 0, bytesSent: 0))
    }

    /// Web の `summarizeStats` と同じ規則で集計する。`report` は統計 ID をキーにした辞書。
    static func summarize(_ report: [String: CallStatsEntry], at: TimeInterval,
                          previous: CallStatsSample?) -> CallStatsSummary {
        // 使用中の候補ペアだけを集計する（成功済みでも未使用のペアは対象外）。
        var selectedPairID: String?
        for entry in report.values where entry.type == "transport" {
            if let id = entry.values["selectedCandidatePairId"] as? String { selectedPairID = id }
        }
        var pairRtt: Double?
        var remoteInboundRtt: Double?
        var candidateType: String?
        var lossRatio: Double?
        var jitterMs: Double?
        var bytesReceived: UInt64 = 0
        var bytesSent: UInt64 = 0
        // 辞書の順序に依存しないよう、ID 順に走査する。
        for (id, entry) in report.sorted(by: { $0.key < $1.key }) {
            let values = entry.values
            switch entry.type {
            case "candidate-pair":
                let isSelected = selectedPairID.map { $0 == id }
                    ?? (flag(values["selected"]) || flag(values["nominated"]))
                guard isSelected else { continue }
                if let rtt = number(values["currentRoundTripTime"]) { pairRtt = rtt * 1000 }
                let local = (values["localCandidateId"] as? String).flatMap { report[$0] }
                let remote = (values["remoteCandidateId"] as? String).flatMap { report[$0] }
                if let type = local?.values["candidateType"] as? String { candidateType = type }
                if remote?.values["candidateType"] as? String == "relay" { candidateType = "relay" }
            case "inbound-rtp" where values["kind"] as? String == "audio":
                let received = number(values["packetsReceived"]) ?? 0
                let lost = max(0, number(values["packetsLost"]) ?? 0)
                if received + lost > 0 { lossRatio = lost / (received + lost) }
                if let jitter = number(values["jitter"]) { jitterMs = jitter * 1000 }
                bytesReceived += bytes(values["bytesReceived"])
            case "outbound-rtp" where values["kind"] as? String == "audio":
                bytesSent += bytes(values["bytesSent"])
            case "remote-inbound-rtp":
                if remoteInboundRtt == nil, let rtt = number(values["roundTripTime"]) { remoteInboundRtt = rtt * 1000 }
            default: break
            }
        }
        let sample = CallStatsSample(at: at, bytesReceived: bytesReceived, bytesSent: bytesSent)
        return CallStatsSummary(
            rttMs: pairRtt ?? remoteInboundRtt, lossRatio: lossRatio, jitterMs: jitterMs,
            inboundKbps: previous.flatMap { kbps(from: $0.bytesReceived, to: bytesReceived, seconds: at - $0.at) },
            outboundKbps: previous.flatMap { kbps(from: $0.bytesSent, to: bytesSent, seconds: at - $0.at) },
            candidateType: candidateType, sample: sample)
    }

    private static func kbps(from previous: UInt64, to current: UInt64, seconds: TimeInterval) -> Double? {
        guard seconds > 0, current >= previous else { return nil }
        return Double(current - previous) * 8 / 1000 / seconds
    }

    private static func number(_ value: Any?) -> Double? {
        if let value = value as? NSNumber { return value.doubleValue }
        if let value = value as? Double { return value }
        if let value = value as? Int { return Double(value) }
        return nil
    }

    private static func bytes(_ value: Any?) -> UInt64 {
        if let value = value as? NSNumber { return value.uint64Value }
        if let value = value as? UInt64 { return value }
        if let value = value as? Int, value > 0 { return UInt64(value) }
        return 0
    }

    private static func flag(_ value: Any?) -> Bool {
        if let value = value as? NSNumber { return value.boolValue }
        return value as? Bool ?? false
    }
}

/// Web の `formatMs` / `formatPercent` / `formatKbps` と同じ表記。
enum CallDiagnosticsFormat {
    static func ms(_ value: Double?) -> String {
        guard let value else { return "-" }
        return "\(Int(value.rounded())) ms"
    }

    static func percent(_ value: Double?) -> String {
        guard let value else { return "-" }
        return String(format: "%.1f%%", value * 100)
    }

    static func kbps(_ value: Double?) -> String {
        guard let value else { return "-" }
        return String(format: "%.0f kbps", value)
    }

    /// 最後に成功した heartbeat からの経過秒数。
    static func heartbeat(lastSuccess: Date?, now: Date) -> String {
        guard let lastSuccess else { return "-" }
        return "\(max(0, Int(now.timeIntervalSince(lastSuccess).rounded())))s"
    }
}

enum CallRetryPolicy {
    static func isTransient(_ error: Error) -> Bool {
        if let error = error as? URLError {
            return [.timedOut, .networkConnectionLost, .notConnectedToInternet,
                    .cannotConnectToHost, .cannotFindHost, .dnsLookupFailed].contains(error.code)
        }
        if case ZooError.rejected(let status, _) = error {
            return [408, 429, 500, 502, 503, 504].contains(status)
        }
        return false
    }
}
