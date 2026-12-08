import Foundation

/// 入室から最初の相手とつながるまでの計測結果。時間はミリ秒。
/// IP アドレス・ユーザー ID・session ID は持たない。
struct CallConnectReport: Encodable, Equatable, Sendable {
    enum Outcome: String, Sendable { case connected, failed, abandoned }

    var mode = "mesh"
    let outcome: Outcome
    var mediaMs: Int?
    var roomStateMs: Int?
    var connectedMs: Int?
    var peers: Int?
    var candidateType: String?

    /// Web の `toCandidateType` と同じく、既知の種類以外は `unknown` にする。
    static func normalizedCandidateType(_ value: String?) -> String {
        guard let value, ["host", "srflx", "prflx", "relay"].contains(value) else { return "unknown" }
        return value
    }

    private enum CodingKeys: String, CodingKey {
        case kind, platform, mode, outcome
        case mediaMs = "media_ms", roomStateMs = "room_state_ms", connectedMs = "connected_ms"
        case peers, candidateType = "candidate_type"
    }

    func encode(to encoder: any Encoder) throws {
        var values = encoder.container(keyedBy: CodingKeys.self)
        try values.encode("call_connect", forKey: .kind)
        try values.encode("ios", forKey: .platform)
        try values.encode(mode, forKey: .mode)
        try values.encode(outcome.rawValue, forKey: .outcome)
        try values.encodeIfPresent(mediaMs, forKey: .mediaMs)
        try values.encodeIfPresent(roomStateMs, forKey: .roomStateMs)
        try values.encodeIfPresent(connectedMs, forKey: .connectedMs)
        try values.encodeIfPresent(peers, forKey: .peers)
        try values.encodeIfPresent(candidateType, forKey: .candidateType)
    }

    /// `POST /api/telemetry` の本文（`{"events":[...]}`）。
    func telemetryBody() throws -> Data {
        struct Body: Encodable { let events: [CallConnectReport] }
        return try JSONEncoder().encode(Body(events: [self]))
    }
}

/// 入室 1 回について、入室の操作から最初の相手とつながるまでを測る。Web の `CallConnectTimer` と同じ規則。
///
/// - `room_state` の時点で自分しかいない入室と、SFU の部屋は送らない。
/// - つながる前に通話全体が失敗したら `failed`、つながる前に抜けたら `abandoned`。
///   `room_state` の前に抜けたら、送らずに計測を終える。
/// - つながる前に SFU に切り替わったら、送らずに計測を終える（`cancel()`）。
/// - 1 入室で 1 回だけ、送る値を返す（返さないときは nil）。
struct CallConnectTimer {
    private let now: () -> TimeInterval
    private var startedAt: TimeInterval?
    private var mediaAt: TimeInterval?
    private var roomStateAt: TimeInterval?
    private var peers = 0
    private var done = true

    /// `now` は単調増加する時刻（秒）。
    init(now: @escaping () -> TimeInterval = { ProcessInfo.processInfo.systemUptime }) {
        self.now = now
    }

    /// 入室の操作。前の入室の測定は、送らずに捨てる。
    mutating func start() {
        startedAt = now()
        mediaAt = nil
        roomStateAt = nil
        peers = 0
        done = false
    }

    /// マイクが使えるようになった。
    mutating func media() {
        guard !done, mediaAt == nil else { return }
        mediaAt = now()
    }

    /// `room_state` が届いた。`peers` は自分以外の人数。
    mutating func roomState(peers: Int, mode: String?) {
        guard !done, roomStateAt == nil else { return }
        roomStateAt = now()
        self.peers = peers
        if peers <= 0 || mode == "sfu" { done = true }
    }

    /// 最初の相手と connected になった。経路の種類は呼び出し側で埋める。
    mutating func connected() -> CallConnectReport? { finish(.connected) }

    /// つながる前に通話全体が失敗した。1 人の相手の失敗では呼ばない（ほかの相手がつながる可能性がある）。
    mutating func failed() -> CallConnectReport? { finish(.failed) }

    /// つながる前に抜けた。
    mutating func abandon() -> CallConnectReport? { finish(.abandoned) }

    /// 送らずに計測を終える（つながる前に SFU に切り替わったときなど）。
    mutating func cancel() { done = true }

    private mutating func finish(_ outcome: CallConnectReport.Outcome) -> CallConnectReport? {
        guard !done else { return nil }
        // room_state の前に終わった入室も、計測は終える。送るのだけを省く。
        done = true
        guard let startedAt, let roomStateAt else { return nil }
        let ms = { (seconds: TimeInterval) -> Int? in
            guard seconds.isFinite, seconds >= 0 else { return nil }
            return Int((seconds * 1000).rounded())
        }
        return CallConnectReport(
            outcome: outcome,
            mediaMs: mediaAt.flatMap { ms($0 - startedAt) },
            roomStateMs: ms(roomStateAt - startedAt),
            connectedMs: outcome == .connected ? ms(now() - roomStateAt) : nil,
            peers: peers)
    }
}
