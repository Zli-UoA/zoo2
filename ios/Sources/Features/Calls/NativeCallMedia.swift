import AVFAudio
import AVFoundation
import Foundation
@preconcurrency import WebRTC

@MainActor
protocol CallMedia: AnyObject {
    var onPeerState: (@MainActor (String, CallPeerState) -> Void)? { get set }
    func start(sessionID: String, room: CallRoom, signal: @escaping @MainActor (String, CallSignal) -> Void,
               failed: @escaping @MainActor () -> Void) throws
    func handle(_ event: CallEvent) async throws
    func mute(_ muted: Bool)
    func speaker(_ enabled: Bool) throws
    func diagnostics() async -> [CallPeerDiagnostics]
    /// 相手との使用中の経路の種類（host / srflx / prflx / relay）。取れなければ nil。
    func candidateType(peerID: String) async -> String?
    /// 自分のマイクのトラック状態（live / ended / disabled）。デバイス名は返さない。
    var microphoneState: String? { get }
    func close()
    /// 映像（docs/calls.md「ビデオと画面共有」）。この通話で映像を送受信できるか。
    var videoAvailable: Bool { get }
    /// 相手ごとの映像の transceiver・送るカメラ・自分のタイルの段階が変わったときに呼ぶ。
    func setVideoObserver(_ observer: (@MainActor () -> Void)?)
    /// カメラのオン・オフと、前面・背面の切り替え。送信は `replaceTrack`（sender.track の差し替え）だけで行う。
    func setCamera(_ on: Bool, front: Bool) async throws
    /// 相手から届いているカメラ・画面共有の映像。
    func remoteVideo(peerID: String) -> CallRemoteVideo?
    /// 送っているカメラの映像（自分のタイル用）。止めていれば nil。
    var localCamera: RTCVideoTrack? { get }
    /// 自分のカメラのタイルに出す段階。
    var cameraTileQuality: CallTileQuality? { get }
    func setQualityLimit(_ level: CallQualityLevel)
    /// 前面と背面を切り替えられるか（カメラが 2 台以上あるか）。
    var cameraSwitchable: Bool { get }
    /// 実際に開いているカメラが前面か。開始のときは要求と違う向きで始めることがある。分からなければ nil。
    var openedCameraFront: Bool? { get }
}

extension CallMedia {
    var microphoneState: String? { nil }
    func candidateType(peerID: String) async -> String? { nil }
    var videoAvailable: Bool { false }
    func setVideoObserver(_ observer: (@MainActor () -> Void)?) {}
    func setCamera(_ on: Bool, front: Bool) async throws { if on { throw CallCameraError.unavailable } }
    func remoteVideo(peerID: String) -> CallRemoteVideo? { nil }
    var localCamera: RTCVideoTrack? { nil }
    var cameraTileQuality: CallTileQuality? { nil }
    func setQualityLimit(_ level: CallQualityLevel) {}
    var cameraSwitchable: Bool { false }
    var openedCameraFront: Bool? { nil }
}

struct CallRemoteVideo {
    let camera: RTCVideoTrack?
    let screen: RTCVideoTrack?
}

enum CallCameraError: Error, Equatable {
    case unavailable, notFound
}

@MainActor
protocol CallWaitingAudio: AnyObject {
    func start(failed: @escaping @MainActor () -> Void) throws
    func stop()
}

@MainActor
final class NativeCallWaitingAudio: CallWaitingAudio {
    private let onInput: (@Sendable () -> Void)?
    private let onLevel: (@Sendable (Float) -> Void)?
    private var engine: AVAudioEngine?
    private var observer: (any NSObjectProtocol)?
    private var generation = UUID()
    var isRunning: Bool { engine?.isRunning == true }

    init(onInput: (@Sendable () -> Void)? = nil, onLevel: (@Sendable (Float) -> Void)? = nil) {
        self.onInput = onInput
        self.onLevel = onLevel
    }

    func start(failed: @escaping @MainActor () -> Void) throws {
        guard engine == nil else { return }
        let engine = AVAudioEngine()
        let input = engine.inputNode
        let format = input.outputFormat(forBus: 0)
        guard format.sampleRate > 0, format.channelCount > 0 else { throw ZooError.invalidResponse }
        // 待機中も通話の音声入力を稼働させる。音声は保存・送信せず、WebRTCの音声入出力開始時に譲る。
        // AVFAudioの音声スレッドで呼ばれるため、MainActorの隔離を継承させない。
        let onInput = onInput
        let onLevel = onLevel
        input.installTap(onBus: 0, bufferSize: 1024, format: format) { @Sendable buffer, _ in
            onInput?()
            guard let onLevel, let samples = buffer.floatChannelData?[0] else { return }
            var peak: Float = 0
            for index in 0..<Int(buffer.frameLength) { peak = max(peak, abs(samples[index * buffer.stride])) }
            onLevel(min(peak, 1))
        }
        self.engine = engine
        do { try engine.start() }
        catch { stop(); throw error }
        let epoch = generation
        observer = NotificationCenter.default.addObserver(forName: .AVAudioEngineConfigurationChange, object: engine, queue: .main) { [weak self] _ in
            Task { @MainActor [weak self] in
                guard let self, generation == epoch, self.engine != nil else { return }
                // Bluetoothの接続などで入力形式が変わった場合も、待機中の音声入力を再構築する。
                stop()
                do { try start(failed: failed) }
                catch { failed() }
            }
        }
    }

    func stop() {
        generation = UUID()
        if let observer { NotificationCenter.default.removeObserver(observer) }
        observer = nil
        engine?.stop()
        engine?.inputNode.removeTap(onBus: 0)
        engine = nil
    }
}

final class WebRTCCallAudioObserver: NSObject, RTCAudioSessionDelegate {
    let changed: @MainActor @Sendable (Bool) -> Void
    init(changed: @escaping @MainActor @Sendable (Bool) -> Void) { self.changed = changed }
    func audioSessionDidStartPlayOrRecord(_ session: RTCAudioSession) {
        Task { @MainActor [changed] in changed(true) }
    }
    func audioSessionDidStopPlayOrRecord(_ session: RTCAudioSession) {
        Task { @MainActor [changed] in changed(false) }
    }
}

@MainActor
final class NativeCallMedia: NSObject, CallMedia {
    var systemAudio = false
    var onPeerState: (@MainActor (String, CallPeerState) -> Void)?
    private final class Peer {
        let connection: RTCPeerConnection
        var candidates: [CallSignal.Candidate] = []
        var lastAnswer: (offer: String, signal: CallSignal)?
        var lastOffer: CallSignal?
        /// 映像の transceiver。双方が映像に対応しているときだけある。
        var video: PeerVideo?
        /// 受信側の `video_pause` で受け取った最大の番号と、カメラを止める希望（docs/calls.md「受信側からの停止の依頼」）。
        var pauseSeq = -1
        var cameraPaused = false
        var state: CallPeerState = .connecting
        var recovery: Task<Void, Never>?
        var recoveryID = UUID()
        var restartCount = 0
        var sendingDescription = false
        var localCandidates: [CallSignal.Candidate] = []
        var ignoringOffer = false
        init(_ connection: RTCPeerConnection) { self.connection = connection }
    }
    private struct PeerVideo {
        let camera: RTCRtpTransceiver
        let screen: RTCRtpTransceiver
        var mids: CallVideoMids? {
            let mids = CallVideoMids(camera: camera.mid, screen: screen.mid)
            return mids.isValid ? mids : nil
        }
    }
    // 映像を送受信するため、VP8 などの既定のコーデックを持つ factory を使う（nil だと映像のコーデックがなく、m=video を交渉できない）。
    private let factory = RTCPeerConnectionFactory(
        encoderFactory: RTCDefaultVideoEncoderFactory(),
        decoderFactory: RTCDefaultVideoDecoderFactory()
    )
    private let constraints = RTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: nil)
    private var peers: [String: Peer] = [:]
    private var early: [String: [CallSignal.Candidate]] = [:]
    private var left: Set<String> = []
    private var iceServers: [RTCIceServer] = []
    private var track: RTCAudioTrack?
    /// ビットレート計算用に、相手ごとの前回の累計バイト数を保持する。
    private var statsSamples: [String: CallStatsSample] = [:]
    private var sessionID = ""
    private var generation = UUID()
    private var audioActive = false
    private var systemAudioActive = false
    private let waitingAudio: any CallWaitingAudio
    private var webRTCAudioRunning = false
    private(set) var audioObserver: WebRTCCallAudioObserver?
    private var mediaOperation: Task<Void, Error>?
    private var signal: (@MainActor (String, CallSignal) -> Void)?
    private var failed: (@MainActor () -> Void)?
    private let waitForInitialTimeout: @MainActor () async throws -> Void
    private let restartTimeout: Duration
    /// この通話で映像に対応すると申告したか（`GET /call/stream?video=1`）。申告と同じ値にする。
    var videoEnabled = false
    private var videoCapable: [String: Bool] = [:]
    /// 映像付きでつなげなかった相手。以後は音声だけでオファーする。
    private var audioOnly: Set<String> = []
    /// session_id の大きい側が、音声だけでつなぎ直すためにオファーする相手。
    private var forcedOfferer: Set<String> = []
    private var videoObserver: (@MainActor () -> Void)?
    private var cameraSource: RTCVideoSource?
    private var capturer: RTCCameraVideoCapturer?
    private var cameraTrack: RTCVideoTrack?
    private var cameraRequest = 0
    private(set) var cameraOn = false
    private(set) var openedCameraFront: Bool?
    private var qualityLimit: CallQualityLevel = .high
    func setQualityLimit(_ level: CallQualityLevel) {
        qualityLimit = level
        for (id, peer) in peers { applyVideoEncoding(id, peer: peer) }
    }
    private var linkQuality: [String: CallLinkQuality] = [:]
    /// 相手ごとに、カメラの送信に実際に設定できた段階。
    private var appliedLevels: [String: CallQualityLevel] = [:]
    /// 設定を拒まれた相手。成功するまで、次のポーリングでかけ直す（Web の `encodingFailed`）。
    private var encodingFailed: Set<String> = []
    private var cpuLimited = false
    private var cpuHoldUntil: TimeInterval = 0
    private var lastVideoPeerCount = -1
    private var qualityTask: Task<Void, Never>?
    private(set) var cameraTileQuality: CallTileQuality?

    init(waitForInitialTimeout: @escaping @MainActor () async throws -> Void = { try await Task.sleep(for: .seconds(20)) },
         restartTimeout: Duration = .seconds(12), waitingAudio: any CallWaitingAudio = NativeCallWaitingAudio()) {
        self.waitForInitialTimeout = waitForInitialTimeout
        self.restartTimeout = restartTimeout
        self.waitingAudio = waitingAudio
        super.init()
    }

    private static var audioConfiguration: RTCAudioSessionConfiguration {
        let configuration = RTCAudioSessionConfiguration.webRTC()
        configuration.category = AVAudioSession.Category.playAndRecord.rawValue
        configuration.mode = AVAudioSession.Mode.voiceChat.rawValue
        configuration.categoryOptions = [.allowBluetoothHFP]
        return configuration
    }

    static func prepareSystemAudio() throws {
        let audio = RTCAudioSession.sharedInstance()
        audio.useManualAudio = true
        audio.isAudioEnabled = false
        audio.lockForConfiguration()
        defer { audio.unlockForConfiguration() }
        try audio.setConfiguration(audioConfiguration)
    }

    func setSystemAudioActive(_ active: Bool) throws {
        systemAudioActive = active
        try updateWaitingAudio()
    }

    private func updateWaitingAudio() throws {
        if track != nil, !webRTCAudioRunning, systemAudio ? systemAudioActive : audioActive {
            try waitingAudio.start { [weak self] in self?.failed?() }
        } else { waitingAudio.stop() }
    }

    func start(sessionID: String, room: CallRoom, signal: @escaping @MainActor (String, CallSignal) -> Void,
               failed: @escaping @MainActor () -> Void) throws {
        self.sessionID = sessionID
        self.signal = signal
        self.failed = failed
        generation = UUID()
        let epoch = generation
        webRTCAudioRunning = false
        let observer = WebRTCCallAudioObserver { [weak self] running in
            guard let self, generation == epoch, track != nil else { return }
            webRTCAudioRunning = running && !peers.isEmpty
            do { try updateWaitingAudio() }
            catch { self.failed?() }
        }
        audioObserver = observer
        iceServers = room.ice_servers.map { RTCIceServer(urlStrings: $0.urls, username: $0.username, credential: $0.credential) }
        let audio = RTCAudioSession.sharedInstance()
        audio.add(observer)
        if !systemAudio { audio.useManualAudio = false }
        audio.lockForConfiguration()
        let configuration = Self.audioConfiguration
        do {
            if systemAudio { try audio.setConfiguration(configuration) }
            else { try audio.setConfiguration(configuration, active: true) }
        } catch { audio.unlockForConfiguration(); throw error }
        audio.unlockForConfiguration()
        audioActive = !systemAudio
        track = factory.audioTrack(withTrackId: "zoo-audio")
        try updateWaitingAudio()
    }

    private func peer(_ id: String, video withVideo: Bool = false) throws -> Peer {
        if let peer = peers[id] { return peer }
        guard track != nil, id != sessionID, UUID(uuidString: id) != nil, !left.contains(id), peers.count < 5 else {
            throw ZooError.invalidResponse
        }
        let config = RTCConfiguration()
        config.iceServers = iceServers
        config.sdpSemantics = .unifiedPlan
        guard let connection = factory.peerConnection(with: config, constraints: constraints, delegate: self), let track else {
            throw ZooError.invalidResponse
        }
        connection.add(track, streamIds: ["zoo-stream"])
        let peer = Peer(connection)
        // オファー側だけが映像の transceiver を足す。アンサー側は相手のオファーから受け取る（adoptVideo）。
        if withVideo, let camera = addVideoTransceiver(connection), let screen = addVideoTransceiver(connection) {
            peer.video = PeerVideo(camera: camera, screen: screen)
        }
        peer.candidates = early.removeValue(forKey: id) ?? []
        peers[id] = peer
        if peer.video != nil { attachLocalVideo(id, peer: peer); videoChanged() }
        onPeerState?(id, .connecting)
        scheduleRecovery(id, wait: waitForInitialTimeout)
        return peer
    }

    private func join(_ id: String) async throws {
        guard id != sessionID, !left.contains(id), peers[id] == nil else { return }
        let epoch = generation
        let offerer = sessionID < id || forcedOfferer.contains(id)
        let withVideo = videoEnabled && videoCapable[id] == true && !audioOnly.contains(id)
        let peer = try peer(id, video: offerer && withVideo)
        guard offerer else { return }
        peer.sendingDescription = true
        let sdp = try await description(peer.connection, offer: true)
        try await setDescription(peer.connection, sdp: sdp, type: .offer, local: true)
        guard generation == epoch, peers[id] === peer else { return }
        guard let offer = offerSignal(peer, sdp: sdp) else {
            // 圧縮しても上限を超える。音声だけのオファーで作り直す。
            peer.sendingDescription = false
            peer.localCandidates = []
            try await reofferAudioOnly(id)
            return
        }
        sendDescription(id, peer: peer, signal: offer)
    }

    /// 映像付きでつなげない相手と、音声だけのオファーでつなぎ直す。
    /// session_id の大きい側も、ICE の再接続で映像のオファーを送った相手とは、この相手との接続だけを作り直す。
    private func reofferAudioOnly(_ id: String) async throws {
        guard !audioOnly.contains(id), !left.contains(id) else { return }
        audioOnly.insert(id)
        if sessionID > id { forcedOfferer.insert(id) }
        drop(id)
        try await join(id)
    }

    /// 相手との接続を閉じて忘れる。退出・作り直しで使う。
    private func drop(_ id: String) {
        guard let removed = peers.removeValue(forKey: id) else { return }
        removed.recovery?.cancel()
        removed.connection.close()
        statsSamples[id] = nil
        linkQuality[id] = nil
        appliedLevels[id] = nil
        encodingFailed.remove(id)
        if removed.video != nil { videoChanged() }
    }

    /// オファーのシグナル。映像付きなら SDP を圧縮し、mids を添える。上限を超えるなら nil。
    private func offerSignal(_ peer: Peer, sdp: String) -> CallSignal? {
        guard let video = peer.video else { return CallSignal(type: "offer", sdp: sdp) }
        guard let mids = video.mids, let z = CallSdpPacking.pack(sdp) else { return nil }
        let signal = CallSignal(type: "offer", z: z, mids: mids)
        return signal.fitsSignalLimit ? signal : nil
    }

    private func answerSignal(_ peer: Peer, sdp: String) -> CallSignal? {
        guard peer.video != nil else { return CallSignal(type: "answer", sdp: sdp) }
        guard let z = CallSdpPacking.pack(sdp) else { return nil }
        let signal = CallSignal(type: "answer", z: z)
        return signal.fitsSignalLimit ? signal : nil
    }

    func handle(_ event: CallEvent) async throws {
        try await enqueue { [weak self] in try await self?.perform(event) }
    }

    private func enqueue(_ action: @escaping @MainActor () async throws -> Void) async throws {
        let previous = mediaOperation
        let epoch = generation
        // SSEと送信失敗の双方から退出が来ても、実行中のSDP操作にcloseを割り込ませない。
        let operation = Task { @MainActor [weak self] in
            _ = try? await previous?.value
            guard let self, generation == epoch else { return }
            try Task.checkCancellation()
            try await action()
        }
        mediaOperation = operation
        try await withTaskCancellationHandler {
            try await operation.value
        } onCancel: { operation.cancel() }
    }

    private func perform(_ event: CallEvent) async throws {
        guard track != nil else { return }
        let epoch = generation
        switch event {
        case .room(let room):
            for participant in room.participants where participant.id != sessionID {
                videoCapable[participant.id] = participant.video_capable
            }
            for participant in room.participants {
                try Task.checkCancellation()
                try await join(participant.session_id)
            }
        case .joined(let participant):
            if participant.id != sessionID { videoCapable[participant.id] = participant.video_capable }
            try await join(participant.session_id)
        case .updated, .modeChanged: break
        case .left(let id):
            left.insert(id)
            drop(id)
            early[id] = nil
            videoCapable[id] = nil
            audioOnly.remove(id)
            forcedOfferer.remove(id)
            if peers.isEmpty {
                webRTCAudioRunning = false
                try updateWaitingAudio()
            }
        case .signal(let id, let value):
            guard id != sessionID, !left.contains(id), UUID(uuidString: id) != nil else { return }
            switch value.type {
            case "offer":
                guard value.sdp != nil || value.z != nil else { throw ZooError.invalidResponse }
                guard let sdp = value.sdp ?? value.z.flatMap(CallSdpPacking.unpack) else {
                    // 圧縮した SDP を展開できない。オファー側に音声だけで作り直してもらう。
                    signal?(id, CallSignal(type: "video_declined")); return
                }
                if let existing = peers[id] {
                    if let cached = existing.lastAnswer, cached.offer == sdp { signal?(id, cached.signal); return }
                    // 相手が接続を作り直した（音声だけのオファーなど）。古い接続には重ねない。
                    if let remote = existing.connection.remoteDescription,
                       CallSdpPacking.origin(remote.sdp) != CallSdpPacking.origin(sdp) { drop(id) }
                }
                let peer = try peer(id)
                // 更新済みiOS同士が同時に再接続しても、片側だけが自分のofferを取り下げる。
                if peer.connection.signalingState == .haveLocalOffer {
                    guard sessionID > id else { peer.ignoringOffer = true; return }
                    try await setDescription(peer.connection, sdp: "", type: .rollback, local: true)
                    peer.localCandidates = []
                }
                peer.ignoringOffer = false
                peer.sendingDescription = true
                try await setDescription(peer.connection, sdp: sdp, type: .offer, local: false)
                // 相手が映像の m-line を付けてきたら、その transceiver から送受信する。
                if videoEnabled, peer.video == nil, let mids = value.mids, let video = adoptVideo(peer.connection, mids: mids) {
                    peer.video = video
                    attachLocalVideo(id, peer: peer)
                    videoChanged()
                }
                if videoEnabled, peer.video == nil, value.z != nil || value.mids != nil {
                    // 映像のオファーなのに、mids を対応付けられない。映像を受け取れないまま交渉を終えず、音声だけで作り直してもらう。
                    drop(id)
                    signal?(id, CallSignal(type: "video_declined"))
                    return
                }
                try await flush(peer)
                let answer = try await description(peer.connection, offer: false)
                try await setDescription(peer.connection, sdp: answer, type: .answer, local: true)
                guard epoch == generation, peers[id] === peer else { return }
                guard let reply = answerSignal(peer, sdp: answer) else {
                    // 映像付きのアンサーを送れない。オファー側に音声だけで作り直してもらう。
                    peer.sendingDescription = false
                    peer.localCandidates = []
                    signal?(id, CallSignal(type: "video_declined"))
                    return
                }
                peer.lastAnswer = (sdp, reply)
                sendDescription(id, peer: peer, signal: reply)
            case "answer":
                guard let peer = peers[id], peer.connection.signalingState == .haveLocalOffer else { return }
                guard let sdp = value.sdp ?? value.z.flatMap(CallSdpPacking.unpack) else {
                    // 圧縮したアンサーを展開できない。音声だけで作り直す。
                    if value.z != nil { try await reofferAudioOnly(id) }
                    return
                }
                try await setDescription(peer.connection, sdp: sdp, type: .answer, local: false)
                peer.ignoringOffer = false
                try await flush(peer)
                applyVideoEncoding(id, peer: peer)
            case "video_declined":
                try await reofferAudioOnly(id)
            case "video_pause":
                // 受信側がその時点の希望の全体を送る。受け取った最大の番号より小さい依頼は、順が入れ替わったものとして捨てる。
                guard let peer = peers[id], let seq = value.seq, seq >= peer.pauseSeq else { return }
                peer.pauseSeq = seq
                let paused = value.camera == true
                guard paused != peer.cameraPaused else { return }
                peer.cameraPaused = paused
                applyVideoEncoding(id, peer: peer)
                videoChanged()
            case "candidate":
                // 空文字は候補収集の終了通知なので、接続候補として保留・追加しない。
                guard let candidate = value.candidate, !candidate.candidate.isEmpty else { return }
                if let peer = peers[id] {
                    guard !peer.ignoringOffer else { return }
                    if peer.connection.remoteDescription != nil { try await add(candidate, to: peer.connection) }
                    else if peer.candidates.count < 128 { peer.candidates.append(candidate) }
                } else if early.count < 6, (early[id]?.count ?? 0) < 128 {
                    early[id, default: []].append(candidate)
                }
            default: break
            }
        }
    }

    private func sendDescription(_ id: String, peer: Peer, signal description: CallSignal) {
        if description.type == "offer" { peer.lastOffer = description }
        signal?(id, description)
        peer.sendingDescription = false
        // シグナル送信は直列。SDPのPOSTが成功するまで新しいICE候補を対向に送らない。
        let candidates = peer.localCandidates
        peer.localCandidates = []
        for candidate in candidates { signal?(id, CallSignal(type: "candidate", candidate: candidate)) }
    }

    private func scheduleRecovery(_ id: String, delay: Duration) {
        scheduleRecovery(id) { try await Task.sleep(for: delay) }
    }

    private func scheduleRecovery(_ id: String, wait: @escaping @MainActor () async throws -> Void) {
        guard let peer = peers[id], peer.recovery == nil else { return }
        let epoch = generation
        let recoveryID = UUID()
        peer.recoveryID = recoveryID
        peer.recovery = Task { [weak self] in
            do {
                try await wait()
                try Task.checkCancellation()
                guard let self, generation == epoch, peers[id] === peer else { return }
                try await enqueue { [weak self] in
                    guard let self, generation == epoch, peers[id] === peer,
                          peer.recoveryID == recoveryID else { return }
                    peer.recovery = nil
                    if peer.connection.connectionState == .connected { return }
                    let pendingOffer = peer.restartCount > 0 && peer.connection.signalingState == .haveLocalOffer
                        ? peer.lastOffer : nil
                    guard peer.restartCount < 2, peer.connection.remoteDescription != nil,
                          peer.connection.signalingState == .stable || pendingOffer != nil else {
                        peer.state = .failed
                        onPeerState?(id, .failed)
                        failed?()
                        return
                    }
                    peer.state = .reconnecting
                    onPeerState?(id, .reconnecting)
                    if let pendingOffer {
                        // 応答を失った交渉は同じofferを再送し、対向の保存済みanswerを受け取る。
                        peer.restartCount += 1
                        sendDescription(id, peer: peer, signal: pendingOffer)
                        scheduleRecovery(id, delay: restartTimeout)
                        return
                    }
                    peer.sendingDescription = true
                    defer {
                        if generation == epoch, peers[id] === peer, peer.sendingDescription {
                            peer.sendingDescription = false
                            peer.localCandidates.removeAll()
                        }
                    }
                    peer.connection.restartIce()
                    let sdp = try await description(peer.connection, offer: true)
                    guard generation == epoch, peers[id] === peer, peer.recoveryID == recoveryID else { return }
                    try await setDescription(peer.connection, sdp: sdp, type: .offer, local: true)
                    guard generation == epoch, peers[id] === peer else { return }
                    if peer.recoveryID != recoveryID {
                        // 接続復旧で不要になった未送信offerを残すと、次の交渉を開始できない。
                        if peer.connection.signalingState == .haveLocalOffer {
                            try await setDescription(peer.connection, sdp: "", type: .rollback, local: true)
                        }
                        return
                    }
                    peer.restartCount += 1
                    guard let offer = offerSignal(peer, sdp: sdp) else {
                        // 映像付きのオファーが上限を超えた。オファー側なら音声だけで作り直す。
                        try await reofferAudioOnly(id)
                        return
                    }
                    sendDescription(id, peer: peer, signal: offer)
                    scheduleRecovery(id, delay: restartTimeout)
                }
            } catch {
                guard !Task.isCancelled, let self, generation == epoch, peers[id] === peer, peer.recoveryID == recoveryID else { return }
                failed?()
            }
        }
    }

    private func connectionChanged(_ connection: RTCPeerConnection) {
        guard let (id, peer) = peers.first(where: { $0.value.connection === connection }) else { return }
        switch connection.connectionState {
        case .connected:
            peer.recoveryID = UUID()
            peer.recovery?.cancel(); peer.recovery = nil
            peer.restartCount = 0
            peer.state = .connected
            applyVideoEncoding(id, peer: peer)
        case .disconnected, .failed:
            peer.state = .reconnecting
            scheduleRecovery(id, delay: .seconds(3))
        default: break
        }
        onPeerState?(id, peer.state)
    }

    func diagnostics() async -> [CallPeerDiagnostics] {
        let epoch = generation
        var results: [CallPeerDiagnostics] = []
        let observedPeers = peers
        for (id, peer) in observedPeers.sorted(by: { $0.key < $1.key }) {
            let state = peer.state
            let ice: String
            switch peer.connection.iceConnectionState {
            case .new: ice = "未接続"
            case .checking: ice = "確認中"
            case .connected, .completed: ice = "接続済み"
            case .disconnected: ice = "切断"
            case .failed: ice = "失敗"
            case .closed: ice = "終了"
            case .count: ice = "不明"
            @unknown default: ice = "不明"
            }
            let previous = statsSamples[id]
            let now = ProcessInfo.processInfo.systemUptime
            let summary: CallStatsSummary = await withCheckedContinuation { continuation in
                peer.connection.statistics { report in
                    // 候補のアドレスなどは表示用の値に変換する前に捨て、保持しない。
                    let entries = report.statistics.mapValues { CallStatsEntry(type: $0.type, values: $0.values, timestampUs: $0.timestamp_us) }
                    continuation.resume(returning: CallStatsSummary.summarize(entries, at: now, previous: previous))
                }
            }
            guard !Task.isCancelled, generation == epoch else { return [] }
            if peers[id] === peer {
                statsSamples[id] = summary.sample
                results.append(CallPeerDiagnostics(id: id, state: state, iceState: ice, stats: summary))
            }
        }
        statsSamples = statsSamples.filter { peers[$0.key] != nil }
        return results.filter { peers[$0.id] === observedPeers[$0.id] }
    }

    func candidateType(peerID: String) async -> String? {
        guard let peer = peers[peerID] else { return nil }
        let now = ProcessInfo.processInfo.systemUptime
        return await withCheckedContinuation { continuation in
            peer.connection.statistics { report in
                // 候補のアドレスなどは捨て、経路の種類だけを返す。
                let entries = report.statistics.mapValues { CallStatsEntry(type: $0.type, values: $0.values, timestampUs: $0.timestamp_us) }
                continuation.resume(returning: CallStatsSummary.summarize(entries, at: now, previous: nil).candidateType)
            }
        }
    }

    var microphoneState: String? {
        guard let track else { return nil }
        guard track.isEnabled else { return "disabled" }
        switch track.readyState {
        case .live: return "live"
        case .ended: return "ended"
        @unknown default: return nil
        }
    }

    private func description(_ connection: RTCPeerConnection, offer: Bool) async throws -> String {
        try Task.checkCancellation()
        return try await withCheckedThrowingContinuation { continuation in
            let completion: @Sendable (RTCSessionDescription?, Error?) -> Void = { description, error in
                if let error { continuation.resume(throwing: error) }
                else if let description { continuation.resume(returning: description.sdp) }
                else { continuation.resume(throwing: ZooError.invalidResponse) }
            }
            if offer { connection.offer(for: constraints, completionHandler: completion) }
            else { connection.answer(for: constraints, completionHandler: completion) }
        }
    }

    private func setDescription(_ connection: RTCPeerConnection, sdp: String, type: RTCSdpType, local: Bool) async throws {
        try Task.checkCancellation()
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            let completion: @Sendable (Error?) -> Void = { error in
                if let error { continuation.resume(throwing: error) } else { continuation.resume() }
            }
            let description = RTCSessionDescription(type: type, sdp: sdp)
            if local { connection.setLocalDescription(description, completionHandler: completion) }
            else { connection.setRemoteDescription(description, completionHandler: completion) }
        }
    }

    private func add(_ value: CallSignal.Candidate, to connection: RTCPeerConnection) async throws {
        try Task.checkCancellation()
        let candidate = RTCIceCandidate(sdp: value.candidate, sdpMLineIndex: value.sdpMLineIndex ?? -1, sdpMid: value.sdpMid)
        // この候補を使えなくても、同じ相手の別の候補や他の参加者との接続は有効。
        try? await connection.add(candidate)
        try Task.checkCancellation()
    }

    private func flush(_ peer: Peer) async throws {
        let candidates = peer.candidates
        peer.candidates = []
        for value in candidates { try await add(value, to: peer.connection) }
    }

    // MARK: - 映像

    var videoAvailable: Bool { videoEnabled }

    func setVideoObserver(_ observer: (@MainActor () -> Void)?) { videoObserver = observer }

    private func videoChanged() { videoObserver?() }

    /// VP8 と再送（rtx）だけを使う。どのブラウザーも VP8 を復号でき、オファーがシグナルの上限に収まる。
    private lazy var vp8Codecs: [RTCRtpCodecCapability]? = {
        let codecs = self.factory.rtpSenderCapabilities(forKind: kRTCMediaStreamTrackKindVideo).codecs.filter {
            ["video/vp8", "video/rtx"].contains($0.mimeType.lowercased())
        }
        return codecs.contains { $0.mimeType.lowercased() == "video/vp8" } ? codecs : nil
    }()

    private func preferVP8(_ transceiver: RTCRtpTransceiver) {
        guard let vp8Codecs else { return }
        // 非推奨の setCodecPreferences: と名前が重なるため、error: 付きの版を明示して呼ぶ。
        // 設定できなくても、既定のコーデックで送受信できる（オファーが大きくなるだけ）。
        try? transceiver.setCodecPreferences(vp8Codecs, error: ())
    }

    private func addVideoTransceiver(_ connection: RTCPeerConnection) -> RTCRtpTransceiver? {
        let initial = RTCRtpTransceiverInit()
        initial.direction = .sendRecv
        guard let transceiver = connection.addTransceiver(of: .video, init: initial) else { return nil }
        preferVP8(transceiver)
        return transceiver
    }

    /// アンサー側: 相手のオファーが作った映像の transceiver を mids で選び、送信もできるようにする。
    private func adoptVideo(_ connection: RTCPeerConnection, mids: CallVideoMids) -> PeerVideo? {
        func transceiver(_ mid: String) -> RTCRtpTransceiver? {
            connection.transceivers.first { $0.mid == mid && $0.mediaType == .video }
        }
        guard let camera = transceiver(mids.camera), let screen = transceiver(mids.screen) else { return nil }
        for item in [camera, screen] {
            item.setDirection(.sendRecv, error: nil)
            preferVP8(item)
        }
        return PeerVideo(camera: camera, screen: screen)
    }

    /// 送っているカメラを、相手の transceiver に付ける（途中参加・作り直しのとき）。画面共有は送らない。
    private func attachLocalVideo(_ id: String, peer: Peer) {
        guard let video = peer.video else { return }
        video.camera.sender.track = cameraOn ? cameraTrack : nil
        applyVideoEncoding(id, peer: peer)
    }

    /// カメラをエンコードしている相手の数（Web の `videoPeerCount`）。まだつながっていない・切れた相手は数えない。
    /// 一時的な disconnected は数える（数が揺れると、ほかの相手の段階も揺れる）。
    /// 回線の悪化でカメラを止めている相手（`paused`・`audio`）もエンコードしていないので数えない。
    /// 求めた段階ではなく、最後に設定できた段階で見る（止める設定が拒まれたら、送り続けている）。
    private var videoPeerCount: Int {
        peers.filter { id, peer in
            peer.video != nil && !peer.cameraPaused
                && CallVideoQuality.encodings[.camera]![appliedLevels[id] ?? .high]!.active
                && (peer.connection.connectionState == .connected || peer.connection.connectionState == .disconnected)
        }.count
    }

    /// 段階に合わせて、相手へのカメラの送信を設定する（docs/calls.md「通信状況に応じた調整」）。
    private func applyVideoEncoding(_ id: String, peer: Peer) {
        guard cameraOn, let sender = peer.video?.camera.sender else { return }
        let level = CallVideoQuality.effectiveLevel(qualityLimit.lower(linkQuality[id]?.sendLevel ?? .high), peerCount: videoPeerCount,
                                                    cpuLimited: cpuLimited)
        let encoding = CallVideoQuality.encodings[.camera]![level]!
        let parameters = sender.parameters
        guard let first = parameters.encodings.first else { encodingFailed.insert(id); return }
        // 受信側が止めるよう頼んだ相手は、段階の判定は続けたまま送らない。
        let active = encoding.active && !peer.cameraPaused
        first.isActive = active
        first.maxBitrateBps = NSNumber(value: encoding.maxBitrate)
        first.maxFramerate = NSNumber(value: encoding.maxFramerate)
        first.scaleResolutionDownBy = NSNumber(value: encoding.scaleResolutionDownBy)
        parameters.degradationPreference = NSNumber(value: RTCDegradationPreference.balanced.rawValue)
        sender.parameters = parameters
        // 設定を拒まれても例外にならないので、読み直して確かめる。拒まれたら前に設定できた段階のまま表示する。
        let applied = sender.parameters.encodings.first
        if applied?.isActive == active, applied?.maxBitrateBps?.intValue == encoding.maxBitrate {
            appliedLevels[id] = level
            encodingFailed.remove(id)
        } else {
            encodingFailed.insert(id)
        }
    }

    var localCamera: RTCVideoTrack? { cameraOn ? cameraTrack : nil }
    var cameraSwitchable: Bool { RTCCameraVideoCapturer.captureDevices().count >= 2 }

    func remoteVideo(peerID: String) -> CallRemoteVideo? {
        guard let video = peers[peerID]?.video else { return nil }
        return CallRemoteVideo(camera: video.camera.receiver.track as? RTCVideoTrack,
                               screen: video.screen.receiver.track as? RTCVideoTrack)
    }

    /// 要求した向きのカメラ。開始のときはなければ別のカメラで始め、切り替え（`exact`）のときは nil を返す。
    private static func cameraDevice(front: Bool, exact: Bool) -> AVCaptureDevice? {
        let devices = RTCCameraVideoCapturer.captureDevices()
        let requested = devices.first { $0.position == (front ? .front : .back) }
        return exact ? requested : requested ?? devices.first
    }

    /// 640×360 以上でいちばん小さい形式。なければ最大の形式。
    private static func cameraFormat(_ device: AVCaptureDevice) -> AVCaptureDevice.Format? {
        let formats = RTCCameraVideoCapturer.supportedFormats(for: device)
        func size(_ format: AVCaptureDevice.Format) -> (Int32, Int32) {
            let dimensions = CMVideoFormatDescriptionGetDimensions(format.formatDescription)
            return (dimensions.width, dimensions.height)
        }
        let large = formats.filter { size($0).0 >= 640 && size($0).1 >= 360 }
        return large.min { size($0).0 * size($0).1 < size($1).0 * size($1).1 }
            ?? formats.max { size($0).0 * size($0).1 < size($1).0 * size($1).1 }
    }

    func setCamera(_ on: Bool, front: Bool) async throws {
        cameraRequest += 1
        let request = cameraRequest
        // 止めるときは待たずに送信を止める。
        guard on else { stopCamera(); return }
        guard videoEnabled, track != nil else { throw CallCameraError.unavailable }
        guard let device = Self.cameraDevice(front: front, exact: cameraOn), let format = Self.cameraFormat(device) else {
            throw CallCameraError.notFound
        }
        let source = cameraSource ?? factory.videoSource()
        source.adaptOutputFormat(toWidth: 640, height: 360, fps: 15)
        cameraSource = source
        let capturer = self.capturer ?? RTCCameraVideoCapturer(delegate: source)
        self.capturer = capturer
        let cameraTrack = self.cameraTrack ?? factory.videoTrack(with: source, trackId: "zoo-camera")
        self.cameraTrack = cameraTrack
        let maxRate = format.videoSupportedFrameRateRanges.map(\.maxFrameRate).max() ?? 15
        let fps = max(1, min(15, Int(maxRate)))
        // 起動中のカメラを切り替えるときも、同じ capturer で開き直す（キャプチャーの設定を差し替える）。
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            // キャプチャーのキューで呼ばれるため、MainActor の隔離を継承させない。
            capturer.startCapture(with: device, format: format, fps: fps, completionHandler: { @Sendable error in
                if let error { continuation.resume(throwing: error) } else { continuation.resume() }
            })
        }
        // 起動を待つ間に止めた・別のカメラを選んだ・通話を終えたら、この結果は使わない。
        guard request == cameraRequest, track != nil else { throw CancellationError() }
        cameraOn = true
        openedCameraFront = switch device.position {
        case .front: true
        case .back: false
        default: nil
        }
        for (id, peer) in peers { attachLocalVideo(id, peer: peer) }
        watchQuality()
        videoChanged()
    }

    private func stopCamera(notify: Bool = true) {
        cameraRequest += 1
        qualityTask?.cancel(); qualityTask = nil
        linkQuality = [:]; appliedLevels = [:]; encodingFailed = []
        cpuLimited = false; cpuHoldUntil = 0; lastVideoPeerCount = -1
        cameraTileQuality = nil
        capturer?.stopCapture()
        guard cameraOn else { return }
        cameraOn = false
        openedCameraFront = nil
        for peer in peers.values { peer.video?.camera.sender.track = nil }
        if notify { videoChanged() }
    }

    /// 送信の段階のポーリング（docs/calls.md「ポーリング」）。必要な理由: 送信側の統計は通知されない。
    /// 頻度: 2 秒ごと、前の取得が終わる前には始めない。動く条件: カメラを送っている間。
    /// 止まる条件: カメラを止めた・SFU に移った・退出した。サーバーへのリクエストは増えない。
    private func watchQuality() {
        guard qualityTask == nil else { return }
        let epoch = generation
        qualityTask = Task { [weak self] in
            while !Task.isCancelled {
                do { try await Task.sleep(for: CallVideoQuality.pollInterval) } catch { return }
                guard let self, generation == epoch, cameraOn else { return }
                await sampleQuality(epoch: epoch)
            }
        }
    }

    private func sampleQuality(epoch: UUID) async {
        let connected = peers.filter { $0.value.video != nil && $0.value.connection.connectionState == .connected }
        let now = ProcessInfo.processInfo.systemUptime
        var changed: [String] = []
        for (id, peer) in connected.sorted(by: { $0.key < $1.key }) {
            let sample: CallLinkSample = await withCheckedContinuation { continuation in
                peer.connection.statistics { report in
                    // 候補のアドレスなどは読まず、送信の統計だけを数値にする。
                    let entries = report.statistics.mapValues { CallStatsEntry(type: $0.type, values: $0.values, timestampUs: $0.timestamp_us) }
                    continuation.resume(returning: CallLinkSample.read(entries, at: now * 1000))
                }
            }
            guard !Task.isCancelled, generation == epoch, cameraOn, peers[id] === peer else { return }
            var quality = linkQuality[id] ?? CallLinkQuality()
            if quality.push(sample) != nil { changed.append(id) }
            linkQuality[id] = quality
        }
        if connected.keys.contains(where: { linkQuality[$0]?.reading?.cpuLimited == true }) {
            cpuHoldUntil = now + CallVideoQuality.cpuHold
        }
        let cpu = now < cpuHoldUntil
        let count = videoPeerCount
        let all = cpu != cpuLimited || count != lastVideoPeerCount
        cpuLimited = cpu
        lastVideoPeerCount = count
        for (id, peer) in peers where peer.video != nil && (all || changed.contains(id) || encodingFailed.contains(id)) {
            applyVideoEncoding(id, peer: peer)
        }
        // 止めた・再開した設定が通って、エンコードしている相手の数が 3 人の境目をまたいだら、新しい数で全員に
        // かけ直す（数は記録する）
        let after = videoPeerCount
        lastVideoPeerCount = after
        if (after >= CallVideoQuality.crowdPeers) != (count >= CallVideoQuality.crowdPeers) {
            for (id, peer) in peers where peer.video != nil { applyVideoEncoding(id, peer: peer) }
        }
        let quality = CallVideoQuality.summarize(.camera, levels: connected.filter { !$0.value.cameraPaused }.keys.map { appliedLevels[$0] ?? .high })
        if quality != cameraTileQuality {
            cameraTileQuality = quality
            videoChanged()
        }
    }

    func mute(_ muted: Bool) { track?.isEnabled = !muted }

    func speaker(_ enabled: Bool) throws {
        let audio = RTCAudioSession.sharedInstance()
        audio.lockForConfiguration()
        defer { audio.unlockForConfiguration() }
        try audio.overrideOutputAudioPort(enabled ? .speaker : .none)
    }

    func close() {
        stopCamera(notify: false)
        capturer = nil; cameraSource = nil; cameraTrack = nil
        videoObserver = nil
        videoCapable = [:]; audioOnly = []; forcedOfferer = []
        generation = UUID()
        systemAudioActive = false
        waitingAudio.stop()
        if let audioObserver { RTCAudioSession.sharedInstance().remove(audioObserver) }
        audioObserver = nil
        webRTCAudioRunning = false
        mediaOperation?.cancel(); mediaOperation = nil
        signal = nil; failed = nil; onPeerState = nil
        track?.isEnabled = false
        peers.values.forEach { $0.recovery?.cancel(); $0.connection.close() }
        peers = [:]; early = [:]; left = []; track = nil; statsSamples = [:]
        if audioActive {
            audioActive = false
            let audio = RTCAudioSession.sharedInstance()
            audio.lockForConfiguration()
            defer { audio.unlockForConfiguration() }
            try? audio.setActive(false)
        }
    }
}

extension NativeCallMedia: RTCPeerConnectionDelegate {
    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didGenerate candidate: RTCIceCandidate) {
        let identity = ObjectIdentifier(peerConnection)
        let value = CallSignal.Candidate(candidate: candidate.sdp, sdpMid: candidate.sdpMid, sdpMLineIndex: candidate.sdpMLineIndex)
        Task { @MainActor [weak self] in
            guard let self, let id = peers.first(where: { ObjectIdentifier($0.value.connection) == identity })?.key else { return }
            guard let peer = peers[id] else { return }
            if peer.sendingDescription {
                guard peer.localCandidates.count < 128 else { failed?(); return }
                peer.localCandidates.append(value)
            } else { signal?(id, CallSignal(type: "candidate", candidate: value)) }
        }
    }
    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didChange newState: RTCPeerConnectionState) {
        let identity = ObjectIdentifier(peerConnection)
        Task { @MainActor [weak self] in
            guard let self, let peer = peers.values.first(where: { ObjectIdentifier($0.connection) == identity }) else { return }
            connectionChanged(peer.connection)
        }
    }
    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didChange stateChanged: RTCSignalingState) {}
    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didAdd stream: RTCMediaStream) {}
    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didRemove stream: RTCMediaStream) {}
    nonisolated func peerConnectionShouldNegotiate(_ peerConnection: RTCPeerConnection) {}
    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didChange newState: RTCIceConnectionState) {}
    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didChange newState: RTCIceGatheringState) {}
    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didRemove candidates: [RTCIceCandidate]) {}
    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didOpen dataChannel: RTCDataChannel) {}
}
