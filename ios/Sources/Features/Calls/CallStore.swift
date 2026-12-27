import ZooCore
import AVFAudio
import AVFoundation
import Foundation
import Observation
@preconcurrency import WebRTC

/// 通話画面の映像タイル。相手の状態がオンで、映像のトラックが届いているときだけ出す。
struct CallVideoTile: Identifiable {
    enum Kind { case camera, screen, own }
    let id: String
    let track: RTCVideoTrack
    let name: String
    let kind: Kind
    var note: String?
    var hidesPreview = false
}

@Observable @MainActor
final class CallStore {
    let microphoneTest = CallMicrophoneTest()
    private let client: any CallClient
    private let userID: String
    private let makeMedia: @MainActor () -> any CallMedia
    private let permission: @MainActor () async -> Bool
    private let cameraPermission: @MainActor () async -> Bool
    private let makeLiveActivity: @MainActor () -> any CallLiveActivity
    private let retryDelay: Duration
    private let recoveryWaitLimit: Duration
    private let sessionJournal: (any CallSessionJournal)?
    private let reportConnect: @MainActor (CallConnectReport) -> Void
    /// 入室から最初の相手とつながるまでの計測（1 入室につき 1 回だけ送る）。
    @ObservationIgnored private var connectTimer = CallConnectTimer()
    @ObservationIgnored private var recovery: Task<Void, Error>?
    private(set) var recoveryWaiters = 0
    private(set) var channel: Channel?
    private(set) var participants: [CallParticipant] = []
    private var activeCallParticipantCounts: [String: Int] = [:]
    var activeChannelIDs: Set<String> { Set(activeCallParticipantCounts.keys) }
    private var activeCallsGeneration = UUID()
    private var revokedChannelIDs: Set<String> = []
    private var withheldInvitations: [CallInvitation] = []
    private var controls = CallControls()
    var ready: Bool { controls.state.ready }
    private(set) var peerStates: [String: CallPeerState] = [:]
    private(set) var heartbeatRetrying = false
    /// 最後に heartbeat が成功した時刻と、その後の連続失敗回数（通信状況の表示用）。
    private(set) var lastHeartbeatAt: Date?
    private(set) var heartbeatFailures = 0
    private(set) var microphoneState: String?
    private(set) var iceServerKinds: [String] = []
    private(set) var retryChannel: Channel?
    private var retryMuted = false
    private var retrySpeaker = false
    private(set) var diagnostics: [CallPeerDiagnostics] = []
    var muted: Bool { controls.state.muted }
    var speakerEnabled: Bool { controls.state.speakerEnabled }
    var changingMute: Bool { controls.state.changingMute }
    private(set) var invitations: [CallInvitation] = []
    private(set) var unsupportedInvitations: [CallInvitation] = []
    @ObservationIgnored private var invitationRun = UUID()
    @ObservationIgnored private var checks: [String: Task<Void, Never>] = [:]
    private enum IncomingMode: Sendable { case supported, unsupported, unavailable }
    @ObservationIgnored private var checkedModes: [String: IncomingMode] = [:]
    @ObservationIgnored private var pendingIncoming: [CallInvitation] = []

    private(set) var outgoingInvitations: [CallInvitation] = []
    private var submittedInvitations: [CallInvitation] = []
    private var invitationsSeenWhileSending: Set<String> = []
    private var cancelledInvitationExpirations: [String: Date] = [:]
    var inviting: Bool { controls.state.inviting }
    var cancellingInvitations: Set<String> { controls.state.cancellingInvitations }
    var invitationError: String? { controls.state.invitationError }
    var invitationNotice: String? { controls.state.invitationNotice }
    var maxParticipants: Int { controls.state.maxParticipants }
    /// 部屋の方式（`mesh` / `sfu`）。SFU の部屋では映像を送らない。
    var roomMode: String { controls.state.roomMode }
    var cameraOn: Bool { controls.state.cameraOn }
    var cameraFront: Bool { controls.state.cameraFront }
    /// 要求した向きのカメラを開けずに前のカメラへ戻したら、その通話の間は切り替えを出さない（押すたびに映像が途切れるため。Android と同じ）。
    var cameraSwitchFailed: Bool { controls.state.cameraSwitchFailed }
    var changingCamera: Bool { controls.state.changingCamera }
    var cameraError: String? { controls.state.cameraError }
    /// 映像の transceiver・送るカメラ・段階が変わるたびに増える（`videoTiles` の再計算用）。
    private(set) var videoRevision = 0
    @ObservationIgnored private var cameraTask: Task<Void, Never>?
    /// `is_video_on` の送信に失敗した値。次の heartbeat で最新の値だけを送り直す。
    @ObservationIgnored private var pendingVideoState: Bool?
    @ObservationIgnored private var sendingVideoState = false
    /// `/call/state` の送信を直列にする。ミュートとカメラの操作が重なっても、サーバーに届く順が入れ替わらないようにする。
    @ObservationIgnored private var stateLockHeld = false
    @ObservationIgnored private var stateWaiters: [CheckedContinuation<Void, Never>] = []
    var error: String?
    var showingCall: Bool {
        get { controls.state.showingCall }
        set { controls.send(action: .present(newValue)) }
    }
    var sheet: CallControls.Sheet? {
        get { controls.state.sheet }
        set { controls.send(action: .sheet(newValue)) }
    }
    @ObservationIgnored var canStart: ((Bool) -> Bool)?
    @ObservationIgnored var onWillStart: (() -> Void)?
    @ObservationIgnored var onExpiredSession: (() -> Void)?
    @ObservationIgnored var onInvitationsChanged: (([CallInvitation]) -> Void)?
    @ObservationIgnored var onReady: (() -> Void)?
    @ObservationIgnored var prepareSystemCall: ((UUID, Channel) async throws -> Void)?
    @ObservationIgnored var onPeerConnected: (() -> Void)?
    @ObservationIgnored var onFinished: (() -> Void)?
    @ObservationIgnored var onMutedChanged: ((Bool) -> Void)?
    @ObservationIgnored private var media: (any CallMedia)?
    @ObservationIgnored private var liveActivity: (any CallLiveActivity)?
    @ObservationIgnored private var connection: Task<Void, Never>?
    @ObservationIgnored private var heartbeat: Task<Void, Never>?
    @ObservationIgnored private var outgoing: Task<Void, Never>?
    @ObservationIgnored private var timeout: Task<Void, Never>?
    @ObservationIgnored private var mutation: Task<Void, Never>?
    @ObservationIgnored private var signals: AsyncStream<(String, CallSignal)>.Continuation?
    private var sessionID: String?
    private var active = true
    private var systemAudioActive = false

    init(client: any CallClient, userID: String,
         makeMedia: @escaping @MainActor () -> any CallMedia = { NativeCallMedia() },
         permission: @escaping @MainActor () async -> Bool = { await AVAudioApplication.requestRecordPermission() },
         cameraPermission: @escaping @MainActor () async -> Bool = { await AVCaptureDevice.requestAccess(for: .video) },
         retryDelay: Duration = .seconds(1), sessionJournal: (any CallSessionJournal)? = nil,
         recoveryWaitLimit: Duration = .seconds(2),
         makeLiveActivity: @escaping @MainActor () -> any CallLiveActivity = { NativeCallLiveActivity() },
         reportConnect: @escaping @MainActor (CallConnectReport) -> Void = { _ in }) {
        self.client = client; self.userID = userID; self.makeMedia = makeMedia; self.permission = permission
        self.cameraPermission = cameraPermission
        self.reportConnect = reportConnect
        self.retryDelay = retryDelay
        self.recoveryWaitLimit = recoveryWaitLimit
        self.sessionJournal = sessionJournal
        self.makeLiveActivity = makeLiveActivity
    }

    var connectionStatus: String {
        let peers = participants.filter { $0.id != sessionID }.map { (peerStates[$0.id] ?? .connecting).rawValue }
        return controls.connectionStatus(retrying: heartbeatRetrying, peers: peers)
    }

    func refreshDiagnostics() async {
        guard let session = sessionID, let media else { return }
        let result = await media.diagnostics()
        guard !Task.isCancelled, sessionID == session else { return }
        diagnostics = result
        microphoneState = media.microphoneState
    }

    @discardableResult
    func retry() -> Task<Void, Never>? {
        guard let retryChannel, channel == nil else { return nil }
        return start(channel: retryChannel, initialMuted: retryMuted, initialSpeaker: retrySpeaker)
    }

    func hasActiveCall(in channelID: String) -> Bool {
        participantCount(in: channelID) > 0
    }

    func participantCount(in channelID: String) -> Int {
        if ready, channel?.id == channelID { return max(1, participants.count) }
        return activeCallParticipantCounts[channelID] ?? 0
    }

    func isChannelRevoked(_ id: String) -> Bool { revokedChannelIDs.contains(id) }
    func authorizeChannel(_ id: String) {
        guard active, revokedChannelIDs.remove(id) != nil else { return }
        let restored = withheldInvitations.filter {
            $0.channel_id == id && $0.status == "pending" && (ZooDate.parse($0.expires_at) ?? .distantPast) > .now
        }
        withheldInvitations.removeAll { $0.channel_id == id }
        updateIncoming(pendingIncoming + restored.filter { $0.invitee_id == userID })
        outgoingInvitations.append(contentsOf: restored.filter {
            $0.inviter_id == userID && cancelledInvitationExpirations[$0.id] == nil
        })
    }

    func revokeChannel(_ id: String) {
        revokedChannelIDs.insert(id)
        activeCallsGeneration = UUID()
        activeCallParticipantCounts[id] = nil
        if retryChannel?.id == id { retryChannel = nil }
        updateIncoming(pendingIncoming.filter { $0.channel_id != id })
        outgoingInvitations.removeAll { $0.channel_id == id }
        submittedInvitations.removeAll { $0.channel_id == id }
        withheldInvitations.removeAll { $0.channel_id == id }
        if channel?.id == id {
            finish()
            error = "この会話にアクセスできなくなったため、通話を終了しました。"
        }
    }

    func refreshActiveCalls() async {
        guard active, !Task.isCancelled else { return }
        let generation = UUID()
        activeCallsGeneration = generation
        do {
            do {
                try await prepareInterruptedCalls()
            } catch {
                // 自端末の退出失敗だけで、ほかの参加者の通話一覧まで取得不能にしない。
                if case ZooError.expiredSession = error { throw error }
            }
            try Task.checkCancellation()
            guard active else { return }
            let calls = try await client.activeCalls()
            try Task.checkCancellation()
            guard active, activeCallsGeneration == generation else { return }
            activeCallParticipantCounts = Dictionary(calls.filter {
                $0.participant_count > 0 && !revokedChannelIDs.contains($0.channel_id)
            }.map { ($0.channel_id, $0.participant_count) }, uniquingKeysWith: max)
        } catch {
            guard active, !Task.isCancelled, activeCallsGeneration == generation else { return }
            activeCallParticipantCounts = [:]
            if case ZooError.expiredSession = error { onExpiredSession?() }
        }
    }

    func runActiveCalls() async {
        while active, !Task.isCancelled {
            await refreshActiveCalls()
            do { try await Task.sleep(for: .seconds(10)) } catch { return }
        }
    }

    @discardableResult
    func start(channel: Channel, invitationID: String? = nil, systemAudio: Bool = false,
               initialMuted: Bool = false, initialSpeaker: Bool = false,
               requiresLiveActivity: Bool = false) -> Task<Void, Never>? {
        guard active, self.channel == nil, channel.canCall, !revokedChannelIDs.contains(channel.id),
              canStart?(systemAudio) != false else { return nil }
        microphoneTest.stop()
        onWillStart?()
        let callID = UUID()
        let session = callID.uuidString.lowercased()
        self.channel = channel; sessionID = session
        controls.send(action: .start(channelID: channel.id, direct: channel.is_dm, muted: initialMuted, speaker: initialSpeaker))
        error = nil; retryChannel = nil
        connectTimer.start()
        let prepareSystemCall = systemAudio ? nil : self.prepareSystemCall
        let usesSystemAudio = systemAudio || prepareSystemCall != nil
        connection = Task { [weak self] in
            guard let self else { return }
            do {
                guard await permission() else { throw ZooError.rejected(403, "設定でマイクへのアクセスを許可してください。") }
                try Task.checkCancellation()
                guard sessionID == session else { return }
                // iOS の音声トラックは room_state の後に作るため、マイクの許可が取れた時点を media とする。
                connectTimer.media()
                try await prepareInterruptedCalls(in: channel.id)
                guard sessionID == session else { return }
                if requiresLiveActivity {
                    let activity = makeLiveActivity()
                    liveActivity = activity
                    // Siriの録音用Intentは、音声セッションの開始前にLive Activityを必要とする。
                    try activity.start { [weak self] in
                        guard let self, sessionID == session else { return }
                        finish()
                    }
                }
                if let prepareSystemCall { try await prepareSystemCall(callID, channel) }
                try Task.checkCancellation()
                guard sessionID == session else { return }
                // 招待受理後に保存が失敗すると再試行できないため、復旧記録を先に残す。
                try sessionJournal?.record(CallSessionRecord(channelID: channel.id, sessionID: session))
                if let invitationID { try await client.answerCallInvitation(id: invitationID, accept: true) }
                try Task.checkCancellation()
                guard sessionID == session else { return }
                timeout = Task { [weak self] in
                    do { try await Task.sleep(for: .seconds(20)) } catch { return }
                    guard let self, sessionID == session, !ready else { return }
                    fail(URLError(.timedOut), session: session)
                }
                var early: [CallEvent] = []
                try await client.observeCall(channelID: channel.id, sessionID: session) { [weak self] event in
                    guard let self, sessionID == session, !Task.isCancelled else { throw CancellationError() }
                    if case .room(let room) = event {
                        guard !ready, room.participants.count <= 6 else { throw ZooError.invalidResponse }
                        connectTimer.roomState(peers: room.participants.filter { $0.id != session }.count, mode: room.mode)
                        startHeartbeat(channelID: channel.id, session: session)
                        let engine = makeMedia()
                        (engine as? NativeCallMedia)?.systemAudio = usesSystemAudio
                        // 申告（`?video=1`）と同じ値で送受信する。
                        (engine as? NativeCallMedia)?.videoEnabled = CallSdpPacking.isAvailable
                        controls.receive(.room(room.mode ?? "mesh"))
                        engine.setVideoObserver { [weak self] in
                            guard let self, sessionID == session else { return }
                            videoRevision &+= 1
                        }
                        try (engine as? NativeCallMedia)?.setSystemAudioActive(systemAudioActive)
                        media = engine
                        engine.onPeerState = { [weak self] id, state in
                            guard let self, sessionID == session else { return }
                            peerStates[id] = state
                            if state == .connected { onPeerConnected?() }
                            reportConnection(id: id, state: state)
                        }
                        prepareSignals(channelID: channel.id, session: session)
                        try engine.start(sessionID: session, room: room) { [weak self] target, signal in
                            guard let self, sessionID == session else { return }
                            if case .dropped = signals?.yield((target, signal)) { fail(ZooError.invalidResponse, session: session) }
                        } failed: { [weak self] in self?.fail(URLError(.cannotConnectToHost), session: session) }
                        // 再参加でミュートが解除されないよう、相手へtrackを追加する前に適用する。
                        engine.mute(muted)
                        if speakerEnabled { try engine.speaker(true) }
                        if muted { try await sendMute(channelID: channel.id, session: session, value: true) }
                        try Task.checkCancellation()
                        guard sessionID == session else { return }
                        let departed = Set(early.compactMap { event -> String? in
                            if case .left(let id) = event { return id }; return nil
                        })
                        let initial = CallRoom(participants: room.participants.filter { !departed.contains($0.id) },
                                               max_participants: room.max_participants, ice_servers: room.ice_servers,
                                               mode: room.mode)
                        for id in departed {
                            try await engine.handle(.left(id))
                            guard sessionID == session, !Task.isCancelled else { throw CancellationError() }
                        }
                        // 初期メディアが生成するofferの送信先を、処理開始前に登録する。
                        participants = initial.participants
                        try await engine.handle(.room(initial))
                        guard sessionID == session, !Task.isCancelled else { throw CancellationError() }
                        iceServerKinds = Array(Set(room.ice_servers.flatMap(\.urls).compactMap {
                            let kind = String($0.prefix(while: { $0 != ":" })).lowercased()
                            return ["stun", "turn", "turns"].contains(kind) ? kind.uppercased() : nil
                        })).sorted()
                        for pending in early {
                            try await receive(pending, session: session)
                            guard sessionID == session, !Task.isCancelled else { throw CancellationError() }
                        }
                        early = []
                        controls.receive(.ready(capacity: room.max_participants))
                        timeout?.cancel(); timeout = nil
                        // CallKitの応答完了で音声セッションが有効になるため、入室と音声接続を分ける。
                        onReady?()
                    } else if ready { try await receive(event, session: session) }
                    else {
                        guard early.count < 256 else { throw ZooError.invalidResponse }
                        early.append(event)
                    }
                }
                throw URLError(.networkConnectionLost)
            } catch {
                guard !Task.isCancelled else { return }
                fail(error, session: session)
            }
        }
        return connection
    }

    func startAndWait(channel: Channel, requiresLiveActivity: Bool = false) async throws {
        guard start(channel: channel, requiresLiveActivity: requiresLiveActivity) != nil, let requestedSession = sessionID else {
            throw ZooError.auth("別の通話や着信を終了してから、もう一度お試しください。")
        }
        do {
            while sessionID == requestedSession, !ready {
                try await Task.sleep(for: .milliseconds(100))
            }
            try Task.checkCancellation()
            guard sessionID == requestedSession, ready else {
                throw ZooError.auth(error ?? "通話を開始できませんでした。")
            }
        } catch {
            if sessionID == requestedSession { finish() }
            throw error
        }
    }

    private func receive(_ event: CallEvent, session: String) async throws {
        guard sessionID == session else { throw CancellationError() }
        switch event {
        case .joined(let participant), .updated(let participant):
            participants.removeAll { $0.id == participant.id }
            participants.append(participant)
        case .left(let id):
            if id == session { finish(); return }
            participants.removeAll { $0.id == id }
            peerStates[id] = nil
        case .modeChanged(let mode):
            // SFU の部屋では映像を送らない。サーバーも同じトランザクションで映像の状態をオフにする。
            if controls.receive(.room(mode)) == .stopCamera { stopCamera(notify: false) }
        default: break
        }
        try await media?.handle(event)
    }

    // MARK: - 映像（docs/calls.md「ビデオと画面共有」）

    var qualityLimit: CallQualityLevel {
        get { CallQualityLevel(rawValue: controls.state.quality) ?? .high }
        set {
            controls.send(action: .quality(newValue.rawValue))
            media?.setQualityLimit(newValue)
        }
    }
    /// カメラのボタンを使えるか。mesh の部屋で、映像に対応した通話だけ。
    var videoAvailable: Bool { ready && roomMode != "sfu" && media?.videoAvailable == true }

    /// 切り替えのボタンを出すか。カメラがオンで、2 台以上あるときだけ（Android と同じ）。
    var cameraSwitchable: Bool { videoAvailable && cameraOn && !cameraSwitchFailed && media?.cameraSwitchable == true }

    var videoTiles: [CallVideoTile] {
        _ = videoRevision
        guard ready, roomMode != "sfu", let media else { return [] }
        var tiles: [CallVideoTile] = []
        for person in participants where person.id != sessionID {
            guard let video = media.remoteVideo(peerID: person.id) else { continue }
            if person.is_screen_sharing, let track = video.screen {
                tiles.append(CallVideoTile(id: "\(person.id):screen", track: track, name: "\(person.name) の画面", kind: .screen))
            }
            if person.is_video_on, let track = video.camera {
                tiles.append(CallVideoTile(id: "\(person.id):camera", track: track, name: person.name, kind: .camera))
            }
        }
        if cameraOn, let track = media.localCamera {
            tiles.append(CallVideoTile(id: "own", track: track, name: "自分", kind: .own,
                                       note: media.cameraTileQuality?.cameraNote, hidesPreview: media.cameraTileQuality?.hidesPreview == true))
        }
        // 画面共有を先に、自分のカメラを最後に並べる。
        return tiles.filter { $0.kind == .screen } + tiles.filter { $0.kind == .camera } + tiles.filter { $0.kind == .own }
    }

    func toggleCamera() {
        let wasOn = cameraOn
        let available = videoAvailable
        switch controls.send(action: .toggleCamera(available: available)) {
        case .startCamera(let front): startCamera(front: front)
        case .stopCamera: stopCamera(notify: wasOn)
        default: break
        }
    }

    /// 前面と背面のカメラを切り替える。オフのときは、次に使う向きだけを変える。
    func switchCamera() {
        let available = cameraSwitchable
        if case .startCamera(let front) = controls.send(action: .switchCamera(available: available)) {
            startCamera(front: front)
        }
    }

    /// カメラの起動と切り替えは 1 本のキューで順に処理する。
    private func startCamera(front: Bool) {
        guard videoAvailable, let channel, let session = sessionID, let media else { return }
        let previous = cameraTask
        cameraTask = Task { [weak self] in
            await previous?.value
            guard let self, sessionID == session, !Task.isCancelled else { return }
            defer { if sessionID == session, !Task.isCancelled { controls.receive(.cameraSettled) } }
            guard await cameraPermission() else {
                if sessionID == session, !Task.isCancelled {
                    controls.receive(.cameraFailed("カメラの使用が許可されていません。設定でカメラへのアクセスを許可してください。", switching: false))
                }
                return
            }
            guard sessionID == session, !Task.isCancelled, videoAvailable else { return }
            let switching = cameraOn
            do {
                try await media.setCamera(true, front: front)
            } catch {
                guard sessionID == session, !(error is CancellationError) else { return }
                guard switching else {
                    guard !Task.isCancelled else { return }
                    let message = error as? CallCameraError == .notFound ? "カメラが見つかりませんでした。" : "カメラを開始できませんでした。"
                    controls.receive(.cameraFailed(message, switching: false))
                    return
                }
                // 待つ間にカメラをオフにした・退出したら、前のカメラへ戻さない（戻すと送信が再開する）。
                guard !Task.isCancelled, cameraOn else { return }
                controls.receive(.cameraFailed("カメラを切り替えられませんでした", switching: true))
                // 前のカメラへ戻す。戻せなければカメラを止める。
                do {
                    try await media.setCamera(true, front: cameraFront)
                    // 戻す間にオフにしていたら、戻したカメラも止める。
                    if Task.isCancelled || !cameraOn || sessionID != session { try? await media.setCamera(false, front: true) }
                } catch {
                    guard sessionID == session, !(error is CancellationError) else { return }
                    if !Task.isCancelled, cameraOn { toggleCamera() }
                }
                return
            }
            guard sessionID == session, !Task.isCancelled else { return }
            // 開始のときは要求と違う向きで始めることがある。実際に開いた向きを、切り替え先と戻し先の基準にする。
            controls.receive(.cameraStarted(front: media.openedCameraFront ?? front))
            guard !switching else { return }
            sendVideoState(channelID: channel.id, session: session)
        }
    }

    /// 止めるときはキューを待たずに送信を止める。
    private func stopCamera(notify: Bool) {
        cameraTask?.cancel(); cameraTask = nil
        if let media { Task { try? await media.setCamera(false, front: true) } }
        guard notify, let channel, let session = sessionID else { return }
        sendVideoState(channelID: channel.id, session: session)
    }

    private func sendVideoState(channelID: String, session: String) {
        pendingVideoState = cameraOn
        Task { [weak self] in await self?.flushVideoState(channelID: channelID, session: session) }
    }

    /// 最新の `is_video_on` を送る。失敗したら次の heartbeat（10 秒）で送り直す（送信中には積まない）。
    private func flushVideoState(channelID: String, session: String) async {
        // 退出済みのタスクが、次の通話の送信中フラグを変えない。
        guard sessionID == session, !sendingVideoState else { return }
        sendingVideoState = true
        defer { if sessionID == session { sendingVideoState = false } }
        while sessionID == session, !Task.isCancelled, let value = pendingVideoState {
            do {
                try await withStateLock {
                    // 待っている間に変わったミュートを上書きしないよう、送る時点の最新の値を使う。
                    try await client.callCommand(channelID: channelID, action: "state", body: [
                        "session_id": .string(session), "is_muted": .bool(muted), "is_video_on": .bool(value),
                    ])
                }
            } catch { return }
            // 応答を待つ間に通話が終わっていたら、次の通話の保留値を消さない。
            guard sessionID == session else { return }
            if pendingVideoState == value { pendingVideoState = nil }
        }
    }

    private func reportConnection(id: String, state: CallPeerState) {
        // 1 人の相手の失敗では計測を終えない（ほかの相手がつながる可能性がある）。failed は通話全体の fail() でだけ送る。
        guard state == .connected, let report = connectTimer.connected() else { return }
        let send = reportConnect, media = self.media
        // 時刻はここで決め、経路の種類は統計を待ってから送る。通話の処理は待たせない。
        Task { [weak media] in
            var report = report
            report.candidateType = CallConnectReport.normalizedCandidateType(await media?.candidateType(peerID: id))
            send(report)
        }
    }

    private func prepareSignals(channelID: String, session: String) {
        let (stream, continuation) = AsyncStream<(String, CallSignal)>.makeStream(bufferingPolicy: .bufferingOldest(256))
        signals = continuation
        outgoing = Task { [weak self] in
            guard let self else { return }
            do {
                for await (target, original) in stream {
                    try Task.checkCancellation()
                    guard sessionID == session else { return }
                    guard participants.contains(where: { $0.id == target }) else { continue }
                    var signal = original
                    signal.signal_id = UUID().uuidString.lowercased()
                    let body: [String: JSONValue] = ["session_id": .string(session), "target_session_id": .string(target), "signal": try signal.json()]
                    for attempt in 0..<3 {
                        guard !Task.isCancelled, sessionID == session else { return }
                        do {
                            try await client.callCommand(channelID: channelID, action: "signal", body: body)
                            break
                        } catch {
                            guard !Task.isCancelled, sessionID == session else { return }
                            if case ZooError.rejected(404, let detail) = error,
                               !participants.contains(where: { $0.id == target }) || detail.hasPrefix("Target participant") {
                                participants.removeAll { $0.id == target }
                                try await media?.handle(.left(target))
                                break
                            }
                            if CallRetryPolicy.isTransient(error), attempt < 2 {
                                try await Task.sleep(for: retryDelay * (attempt + 1))
                            } else { throw error }
                        }
                    }
                }
            } catch { if !Task.isCancelled { fail(error, session: session) } }
        }
    }

    private func startHeartbeat(channelID: String, session: String) {
        heartbeat = Task { [weak self] in
            guard let self else { return }
            do {
                while sessionID == session, !Task.isCancelled {
                    // presenceの有効期間は30秒。短い障害だけを1秒・2秒の待機で再試行する。
                    for attempt in 0..<3 {
                        do {
                            try await client.callCommand(channelID: channelID, action: "heartbeat", body: ["session_id": .string(session)])
                            guard sessionID == session, !Task.isCancelled else { return }
                            heartbeatRetrying = false
                            lastHeartbeatAt = Date()
                            heartbeatFailures = 0
                            if pendingVideoState != nil {
                                Task { [weak self] in await self?.flushVideoState(channelID: channelID, session: session) }
                            }
                            break
                        } catch {
                            guard sessionID == session, !Task.isCancelled else { return }
                            heartbeatFailures += 1
                            guard CallRetryPolicy.isTransient(error), attempt < 2 else { throw error }
                            heartbeatRetrying = true
                            try await Task.sleep(for: retryDelay * (attempt + 1))
                        }
                    }
                    try await Task.sleep(for: .seconds(10))
                }
            } catch { if !Task.isCancelled { fail(error, session: session) } }
        }
    }

    func toggleMute() {
        guard let channel, let session = sessionID,
              case .mute(let value) = controls.send(action: .toggleMute) else { return }
        media?.mute(value)
        onMutedChanged?(value)
        mutation = Task { [weak self] in
            guard let self else { return }
            do {
                try await sendMute(channelID: channel.id, session: session, value: value)
                if sessionID == session { controls.receive(.muteApplied) }
            } catch { if !Task.isCancelled { fail(error, session: session) } }
        }
    }

    private func withStateLock<T>(_ body: () async throws -> T) async rethrows -> T {
        if stateLockHeld { await withCheckedContinuation { stateWaiters.append($0) } } else { stateLockHeld = true }
        defer {
            if stateWaiters.isEmpty { stateLockHeld = false } else { stateWaiters.removeFirst().resume() }
        }
        return try await body()
    }

    private func sendMute(channelID: String, session: String, value: Bool) async throws {
        for attempt in 0..<3 {
            try Task.checkCancellation()
            guard sessionID == session else { throw CancellationError() }
            do {
                try await withStateLock {
                    // 待っている間にミュートが変わっていたら、最新の値を送る。
                    try await client.callCommand(channelID: channelID, action: "state",
                                                 body: ["session_id": .string(session), "is_muted": .bool(muted)])
                }
                return
            } catch {
                guard CallRetryPolicy.isTransient(error), attempt < 2 else { throw error }
                try await Task.sleep(for: retryDelay * (attempt + 1))
            }
        }
    }

    func toggleSpeaker() {
        guard case .speaker(let value) = controls.send(action: .toggleSpeaker) else { return }
        do {
            try media?.speaker(value)
            controls.receive(.speakerApplied(value))
        }
        catch { self.error = "音声の出力先を変更できませんでした。" }
    }

    func setSystemAudioActive(_ active: Bool) {
        systemAudioActive = active
        do { try (media as? NativeCallMedia)?.setSystemAudioActive(active) }
        catch { if let sessionID { fail(error, session: sessionID) } }
    }

    func finish() {
        if let report = connectTimer.abandon() { reportConnect(report) }
        let oldChannel = channel?.id
        let oldSession = sessionID
        sessionID = nil
        systemAudioActive = false
        connection?.cancel(); connection = nil
        heartbeat?.cancel(); heartbeat = nil
        outgoing?.cancel(); outgoing = nil
        timeout?.cancel(); timeout = nil
        mutation?.cancel(); mutation = nil
        signals?.finish(); signals = nil
        media?.close(); media = nil
        liveActivity?.finish(); liveActivity = nil
        channel = nil; participants = []
        controls.send(action: .finish)
        peerStates = [:]; diagnostics = []; iceServerKinds = []; heartbeatRetrying = false; retryChannel = nil
        lastHeartbeatAt = nil; heartbeatFailures = 0; microphoneState = nil
        cameraTask?.cancel(); cameraTask = nil
        pendingVideoState = nil; sendingVideoState = false
        retryMuted = false; retrySpeaker = false
        submittedInvitations = []; invitationsSeenWhileSending = []
        if let oldChannel, let oldSession {
            onFinished?()
            let client = client
            let journal = sessionJournal
            Task { [weak self] in
                do {
                    let record = CallSessionRecord(channelID: oldChannel, sessionID: oldSession)
                    try await Self.leave(record, client: client)
                    try journal?.remove(record)
                    await self?.refreshActiveCalls()
                } catch {
                    // 退出できなかった記録は、次回の一覧更新・発信・再起動で再試行する。
                }
            }
        }
    }

    private func prepareInterruptedCalls(in channelID: String? = nil) async throws {
        guard let sessionJournal, try sessionJournal.load().contains(where: { $0.sessionID != sessionID }) else { return }
        let completed = AsyncStream<Void>.makeStream()
        Task { [weak self] in
            defer { completed.continuation.yield(()) }
            do { try await self?.recoverInterruptedCalls(preferredChannelID: channelID) }
            catch {
                if self?.active == true, case ZooError.expiredSession = error { self?.onExpiredSession?() }
            }
        }
        let limit = recoveryWaitLimit
        let deadline = Task {
            do { try await Task.sleep(for: limit) } catch { return }
            completed.continuation.yield(())
        }
        defer { deadline.cancel(); completed.continuation.finish() }
        // 通常は退出を先行させるが、一覧更新や着信応答を止め続けないよう待機を制限する。
        for await _ in completed.stream { break }
        try Task.checkCancellation()
    }

    private func recoverInterruptedCalls(preferredChannelID: String? = nil) async throws {
        recoveryWaiters += 1
        defer { recoveryWaiters -= 1 }
        guard active, !Task.isCancelled else { throw CancellationError() }
        if let recovery { try await recovery.value; return }
        guard let sessionJournal else { return }
        let interrupted = try sessionJournal.load().filter { $0.sessionID != sessionID }.sorted {
            $0.channelID == preferredChannelID && $1.channelID != preferredChannelID
        }
        guard !interrupted.isEmpty else { return }
        let client = client
        let task = Task {
            for record in interrupted {
                try Task.checkCancellation()
                do {
                    try await Self.leave(record, client: client)
                    try Task.checkCancellation()
                    try sessionJournal.remove(record)
                } catch {
                    try Task.checkCancellation()
                    if error is CancellationError { throw error }
                    if case ZooError.expiredSession = error { throw error }
                    // 失敗した記録は保持し、ほかの退出処理と新しい通話を妨げない。
                }
            }
        }
        recovery = task
        defer { recovery = nil }
        try await task.value
    }

    private static func leave(_ record: CallSessionRecord, client: any CallClient) async throws {
        do {
            try await client.callCommand(channelID: record.channelID, action: "leave",
                                         body: ["session_id": .string(record.sessionID)])
        } catch ZooError.rejected(let status, _) where status == 403 || status == 404 {
            // 既に退出済みか閲覧権限を失った通話は、後続の発信を妨げない。
        }
    }

    private func fail(_ error: Error, session: String) {
        guard sessionID == session else { return }
        if let report = connectTimer.failed() { reportConnect(report) }
        let previousChannel = channel
        let previousMuted = muted
        let previousSpeaker = speakerEnabled
        finish()
        if CallRetryPolicy.isTransient(error) {
            retryChannel = previousChannel
            retryMuted = previousMuted; retrySpeaker = previousSpeaker
            self.error = "通話の接続が途切れました。通信環境を確認して再接続してください。"
        } else { self.error = "通話を続けられませんでした。\(error.localizedDescription)" }
        if case ZooError.expiredSession = error { onExpiredSession?() }
    }

    /// 通話方式を確認している間も、VoIP 通知の着信を Shape で確認済みと扱う。
    func checkingIncoming(_ id: UUID) -> Bool {
        pendingIncoming.contains { UUID(uuidString: $0.id) == id && checkedModes[$0.id] == nil }
    }

    private func publishIncoming() {
        invitations = pendingIncoming.filter { checkedModes[$0.id] == .supported }
        unsupportedInvitations = pendingIncoming.filter { checkedModes[$0.id] == .unsupported }
        if !invitations.isEmpty { microphoneTest.stop() }
        if active { onInvitationsChanged?(invitations) }
    }

    /// 認証更新を待つ時間も含める。共有の更新タスクは止めず、期限後の結果は捨てる。
    private static func incomingMode(_ checker: any CallInvitationModeChecking, channelID: String) async throws -> IncomingMode {
        let (results, continuation) = AsyncThrowingStream<IncomingMode, Error>.makeStream()
        let lookup = Task {
            do {
                let unsupported = try await checker.isSFURoom(channelID: channelID)
                continuation.yield(unsupported ? .unsupported : .supported)
            } catch ZooError.expiredSession {
                continuation.finish(throwing: ZooError.expiredSession)
            } catch ZooError.rejected(let status, _) where status == 403 || status == 404 {
                continuation.yield(.unavailable)
            } catch {
                continuation.yield(.supported)
            }
        }
        let deadline = Task {
            try await Task.sleep(for: .seconds(2))
            continuation.yield(.supported)
        }
        defer { lookup.cancel(); deadline.cancel(); continuation.finish() }
        for try await result in results { return result }
        throw CancellationError()
    }

    private func updateIncoming(_ rows: [CallInvitation]) {
        pendingIncoming = rows
        let ids = Set(rows.map(\.id))
        checkedModes = checkedModes.filter { ids.contains($0.key) }
        for id in Array(checks.keys) where !ids.contains(id) {
            checks.removeValue(forKey: id)?.cancel()
        }
        for row in rows where checks[row.id] == nil && checkedModes[row.id] == nil {
            guard let checker = client as? any CallInvitationModeChecking else {
                checkedModes[row.id] = .supported
                continue
            }
            guard (ZooDate.parse(row.expires_at) ?? .distantPast) > .now else { continue }
            checks[row.id] = Task { [weak self] in
                let mode: IncomingMode
                do {
                    mode = try await Self.incomingMode(checker, channelID: row.channel_id)
                } catch {
                    guard let self, active, !Task.isCancelled else { return }
                    checks[row.id] = nil
                    checkedModes[row.id] = .unavailable
                    if case ZooError.expiredSession = error { onExpiredSession?() }
                    return
                }
                guard let self, active, !Task.isCancelled else { return }
                checks[row.id] = nil
                checkedModes[row.id] = mode
                publishIncoming()
            }
        }
        publishIncoming()
    }

    func runInvitations() async {
        let run = UUID()
        invitationRun = run
        defer {
            if invitationRun == run {
                for check in checks.values { check.cancel() }
                checks.removeAll()
            }
        }
        while active, invitationRun == run, !Task.isCancelled {
            do {
                try await client.observeCallInvitations { [weak self] values in
                    guard let self, active, invitationRun == run, !Task.isCancelled else { return }
                    withheldInvitations = values.filter { revokedChannelIDs.contains($0.channel_id) }
                    updateIncoming(values.filter { $0.invitee_id == userID && $0.status == "pending" && !revokedChannelIDs.contains($0.channel_id) })
                    cancelledInvitationExpirations = cancelledInvitationExpirations.filter { $0.value > .now }
                    outgoingInvitations = values.filter {
                        $0.inviter_id == userID && $0.status == "pending" && cancelledInvitationExpirations[$0.id] == nil
                            && !revokedChannelIDs.contains($0.channel_id)
                    }
                    let receivedIDs = Set(values.map(\.id))
                    if inviting { invitationsSeenWhileSending.formUnion(receivedIDs) }
                    submittedInvitations.removeAll { receivedIDs.contains($0.id) || (ZooDate.parse($0.expires_at) ?? .distantPast) <= .now }
                }
            } catch {
                guard active, invitationRun == run, !Task.isCancelled else { return }
                if case ZooError.expiredSession = error { onExpiredSession?(); return }
                // 購読エラーは取消を意味しない。再同期まで期限内の着信と判定結果を残す。
                updateIncoming(pendingIncoming.filter { (ZooDate.parse($0.expires_at) ?? .distantPast) > .now })
                withheldInvitations.removeAll { (ZooDate.parse($0.expires_at) ?? .distantPast) <= .now }
                outgoingInvitations.removeAll { (ZooDate.parse($0.expires_at) ?? .distantPast) <= .now }
            }
            do { try await Task.sleep(for: .seconds(3)) } catch { return }
        }
    }

    func decline(_ invitation: CallInvitation) async {
        let expires = ZooDate.parse(invitation.expires_at) ?? .distantPast
        for attempt in 0..<3 {
            guard active, !Task.isCancelled, expires > .now else { return }
            do {
                try await client.answerCallInvitation(id: invitation.id, accept: false)
                guard active, !Task.isCancelled else { return }
                updateIncoming(pendingIncoming.filter { $0.id != invitation.id })
                withheldInvitations.removeAll { $0.id == invitation.id }
                return
            } catch {
                guard active, !Task.isCancelled else { return }
                if case ZooError.expiredSession = error { onExpiredSession?(); return }
                let transient: Bool
                if case ZooError.rejected(let status, _) = error { transient = status == 429 || status >= 500 }
                else { transient = isOfflineFailure(error) }
                if transient && attempt < 2 && expires > Date() {
                    do { try await Task.sleep(for: .seconds(min(Double(attempt + 1), expires.timeIntervalSinceNow))) }
                    catch { return }
                    continue
                }
                self.error = "通話への応答を送れませんでした。"
                return
            }
        }
    }

    func pendingOutgoing(at date: Date = .now) -> [CallInvitation] {
        (outgoingInvitations + submittedInvitations).filter { invitation in
            invitation.channel_id == channel?.id && (ZooDate.parse(invitation.expires_at) ?? .distantPast) > date &&
            !participants.contains(where: { $0.user_id == invitation.invitee_id })
        }
    }

    func invitationSlots(at date: Date = .now) -> Int {
        controls.slots(participants: participants.count, pending: Set(pendingOutgoing(at: date).map(\.invitee_id)))
    }

    func invitationCandidates(members: [Person], at date: Date = .now) -> [Person] {
        let people = members.filter { !$0.is_bot && !$0.is_deactivated }
        let ids = controls.candidates(members: people.map(\.id), userID: userID,
                                      present: participants.map(\.user_id), pending: pendingOutgoing(at: date).map(\.invitee_id))
        return people.filter { ids.contains($0.id) }
    }

    func invite(userIDs: Set<String>, members: [Person], channelID: String) async -> Bool {
        guard active, channel?.id == channelID, let session = sessionID else { return false }
        let candidates = Set(invitationCandidates(members: members).map(\.id))
        let slots = invitationSlots()
        guard case .invite(let ids) = controls.send(action: .invite(userIDs, candidates: candidates, slots: slots)) else {
            return false
        }
        invitationsSeenWhileSending = []
        submittedInvitations.removeAll { (ZooDate.parse($0.expires_at) ?? .distantPast) <= .now }
        defer { if sessionID == session { controls.receive(.invitationSettled) } }
        do {
            let created = try await client.inviteToCall(channelID: channelID, userIDs: ids)
            guard active, sessionID == session, !Task.isCancelled else { return false }
            controls.receive(.invited(created.count, requested: ids.count))
            guard !created.isEmpty else { return false }
            // Shapeが遅れても取り消せるように返却IDを保持する。応答前に観測済みの招待は復活させない。
            submittedInvitations += created.filter { !invitationsSeenWhileSending.contains($0.id) }.map {
                CallInvitation(id: $0.id, channel_id: channelID, inviter_id: userID, invitee_id: $0.invitee_id,
                               status: "pending", expires_at: Date.now.addingTimeInterval(30).ISO8601Format())
            }
            return true
        } catch {
            guard active, sessionID == session, !Task.isCancelled else { return false }
            controls.receive(.invitationFailed)
            if case ZooError.expiredSession = error { onExpiredSession?() }
            return false
        }
    }

    func cancelInvitation(_ invitation: CallInvitation) async {
        guard active, ready, invitation.channel_id == channel?.id, invitation.inviter_id == userID,
              let session = sessionID,
              case .cancelInvitation(let id) = controls.send(action: .cancelInvitation(invitation.id)) else { return }
        defer { if sessionID == session { controls.receive(.cancellationSettled(id)) } }
        do {
            try await client.cancelCallInvitation(id: id)
            guard active else { return }
            // 取消APIより遅れて届くpending行で、終了した呼び出しを再表示しない。
            cancelledInvitationExpirations = cancelledInvitationExpirations.filter { $0.value > .now }
            cancelledInvitationExpirations[invitation.id] = ZooDate.parse(invitation.expires_at) ?? .now.addingTimeInterval(30)
            outgoingInvitations.removeAll { $0.id == invitation.id }
            submittedInvitations.removeAll { $0.id == invitation.id }
            withheldInvitations.removeAll { $0.id == invitation.id }
        } catch {
            guard active, sessionID == session, !Task.isCancelled else { return }
            controls.receive(.cancellationFailed)
            if case ZooError.expiredSession = error { onExpiredSession?() }
        }
    }

    func shutdown() {
        microphoneTest.stop()
        recovery?.cancel()
        active = false; finish(); updateIncoming([]); outgoingInvitations = []; cancelledInvitationExpirations = [:]
        withheldInvitations = []
        activeCallParticipantCounts = [:]
        error = nil; showingCall = false
    }
}

/// 通話・着信が音声セッションを設定する前に、テスト用の入力と設定を同期的に解放する。
@Observable @MainActor
final class CallMicrophoneTest {
    private(set) var running = false
    private(set) var level: Float = 0
    private(set) var failure: String?
    @ObservationIgnored private var task: Task<Void, Never>?
    @ObservationIgnored private var releaseAudio: (() -> Void)?

    func stop() {
        task?.cancel()
        task = nil
        releaseAudio?()
        releaseAudio = nil
        running = false
        level = 0
    }

    func start() {
        guard !running else { return }
        running = true
        failure = nil
        task = Task {
            let allowed = await AVAudioApplication.requestRecordPermission()
            guard !Task.isCancelled else { return }
            defer { if !Task.isCancelled { stop() } }
            guard allowed else {
                failure = "設定でマイクの使用を許可してください。"
                return
            }
            let session = AVAudioSession.sharedInstance()
            let category = session.category, mode = session.mode, options = session.categoryOptions
            let (values, levels) = AsyncStream<Float>.makeStream(bufferingPolicy: .bufferingNewest(1))
            let audio = NativeCallWaitingAudio(onLevel: { _ = levels.yield($0) })
            releaseAudio = {
                audio.stop()
                levels.finish()
                try? session.setActive(false, options: .notifyOthersOnDeactivation)
                try? session.setCategory(category, mode: mode, options: options)
            }
            do {
                try session.setCategory(.playAndRecord, mode: .voiceChat)
                try session.setActive(true)
                try audio.start { levels.finish() }
                let timeout = Task {
                    try await Task.sleep(for: .seconds(30))
                    if !Task.isCancelled { self.stop() }
                }
                defer { timeout.cancel() }
                for await value in values {
                    try Task.checkCancellation()
                    level = value
                    try await Task.sleep(for: .milliseconds(100))
                }
            } catch {
                if !Task.isCancelled { failure = "マイクを使用できませんでした。端末の設定を確認してください。" }
            }
        }
    }
}
