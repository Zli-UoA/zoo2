import Foundation
import Observation

/// 端末側は音声・映像の反映を担当する。接続完了までは操作を受け付けない。
public struct CallControls {
    public enum Sheet: String, Identifiable, Encodable {
        case invite, connection, participants
        public var id: String { rawValue }
    }

    public struct State: Encodable {
        public fileprivate(set) var channelID: String?
        public fileprivate(set) var direct = false
        public fileprivate(set) var ready = false
        public fileprivate(set) var showingCall = false
        public fileprivate(set) var sheet: Sheet?
        public fileprivate(set) var muted = false
        public fileprivate(set) var changingMute = false
        public fileprivate(set) var speakerEnabled = false
        public fileprivate(set) var roomMode = "mesh"
        public fileprivate(set) var maxParticipants = 6
        public fileprivate(set) var cameraOn = false
        public fileprivate(set) var cameraFront = true
        public fileprivate(set) var cameraSwitchFailed = false
        public fileprivate(set) var changingCamera = false
        public fileprivate(set) var cameraError: String?
        public fileprivate(set) var quality = 0
        public fileprivate(set) var inviting = false
        public fileprivate(set) var cancellingInvitations: Set<String> = []
        public fileprivate(set) var invitationNotice: String?
        public fileprivate(set) var invitationError: String?

        public var canToggleMute: Bool { ready && !changingMute }
        public var canInvite: Bool { ready && !direct }
        public var canSwitchCamera: Bool { cameraOn && !changingCamera && !cameraSwitchFailed }
        public func canToggleCamera(available: Bool) -> Bool {
            cameraOn || changingCamera || (ready && roomMode != "sfu" && available)
        }
    }

    public enum Action {
        case start(channelID: String, direct: Bool, muted: Bool, speaker: Bool)
        case present(Bool), sheet(Sheet?)
        case invite(Set<String>, candidates: Set<String>, slots: Int)
        case cancelInvitation(String)
        case toggleMute, toggleSpeaker
        case toggleCamera(available: Bool), switchCamera(available: Bool), quality(Int)
        case finish
    }

    public enum Effect: Equatable {
        case mute(Bool), speaker(Bool), startCamera(front: Bool), stopCamera
        case invite([String]), cancelInvitation(String)
    }

    public enum Event {
        case room(String), ready(capacity: Int)
        case muteApplied, speakerApplied(Bool)
        case invited(Int, requested: Int), invitationFailed, invitationSettled
        case cancellationFailed, cancellationSettled(String)
        case cameraStarted(front: Bool), cameraSettled, cameraFailed(String, switching: Bool)
    }

    public private(set) var state = State()
    public init() {}

    @discardableResult
    public mutating func send(action: Action) -> Effect? {
        switch action {
        case .start(let channelID, let direct, let muted, let speaker):
            guard state.channelID == nil else { return nil }
            state.channelID = channelID
            state.direct = direct
            state.showingCall = true
            state.muted = muted
            state.speakerEnabled = speaker
        case .present(let showing):
            state.showingCall = showing
            if !showing { state.sheet = nil }
        case .sheet(let sheet):
            guard sheet == nil || (state.channelID != nil && state.showingCall) else { return nil }
            if sheet == .invite && !state.canInvite { return nil }
            state.sheet = sheet
        case .invite(let ids, let candidates, let slots):
            guard state.canInvite, !state.inviting else { return nil }
            guard canInvite(ids, candidates: candidates, slots: slots) else {
                state.invitationError = "参加者や空き人数が変わりました。招待するメンバーを選び直してください。"
                return nil
            }
            state.inviting = true
            state.invitationError = nil
            state.invitationNotice = nil
            return .invite(ids.sorted())
        case .cancelInvitation(let id):
            guard state.ready, state.cancellingInvitations.insert(id).inserted else { return nil }
            state.invitationError = nil
            return .cancelInvitation(id)
        case .toggleMute:
            guard state.canToggleMute else { return nil }
            state.muted.toggle()
            state.changingMute = true
            return .mute(state.muted)
        case .toggleSpeaker:
            guard state.ready else { return nil }
            return .speaker(!state.speakerEnabled)
        case .toggleCamera(let available):
            guard state.canToggleCamera(available: available) else { return nil }
            if state.cameraOn || state.changingCamera {
                stopVideo()
                return .stopCamera
            }
            state.cameraError = nil
            state.changingCamera = true
            return .startCamera(front: state.cameraFront)
        case .switchCamera(let available):
            guard state.cameraOn else { state.cameraFront.toggle(); return nil }
            guard available, state.canSwitchCamera else { return nil }
            state.cameraError = nil
            state.changingCamera = true
            return .startCamera(front: !state.cameraFront)
        case .quality(let value):
            state.quality = value
        case .finish:
            // 失敗時の再接続とエラーは通話画面に残す。閉じるのは利用者またはホスト。
            let presented = state.showingCall
            state = State()
            state.showingCall = presented
        }
        return nil
    }

    @discardableResult
    public mutating func receive(_ event: Event) -> Effect? {
        guard state.channelID != nil else { return nil }
        switch event {
        case .room(let mode):
            state.roomMode = mode
            if mode == "sfu", state.cameraOn || state.changingCamera {
                stopVideo()
                return .stopCamera
            }
        case .ready(let capacity):
            state.maxParticipants = min(6, max(1, capacity))
            state.ready = true
        case .invited(let count, let requested):
            guard state.inviting else { return nil }
            if count == 0 {
                state.invitationError = "招待できませんでした。満員、参加済み、または呼び出し中の可能性があります。"
            } else {
                state.invitationNotice = count == requested ? "\(count)人に招待を送りました。" :
                    "\(count)人に招待を送りました。残りのメンバーは満員、参加済み、または呼び出し中のため招待できませんでした。"
            }
        case .invitationFailed: state.invitationError = "招待を送れませんでした。接続を確認して、もう一度お試しください。"
        case .invitationSettled: state.inviting = false
        case .cancellationFailed: state.invitationError = "呼び出しを取り消せませんでした。もう一度お試しください。"
        case .cancellationSettled(let id): state.cancellingInvitations.remove(id)
        case .muteApplied: state.changingMute = false
        case .speakerApplied(let value): state.speakerEnabled = value
        case .cameraStarted(let front):
            guard state.changingCamera else { return nil }
            state.cameraFront = front
            state.cameraOn = true
        case .cameraSettled: state.changingCamera = false
        case .cameraFailed(let message, let switching):
            guard state.changingCamera else { return nil }
            state.cameraError = message
            if switching { state.cameraSwitchFailed = true }
        }
        return nil
    }

    private mutating func stopVideo() {
        state.changingCamera = false
        state.cameraOn = false
    }

    public func slots(participants: Int, pending: Set<String>) -> Int {
        max(0, state.maxParticipants - participants - pending.count)
    }

    public func candidates(members: [String], userID: String, present: [String], pending: [String]) -> Set<String> {
        guard state.canInvite else { return [] }
        return Set(members).subtracting(present).subtracting(pending).subtracting([userID])
    }

    public func canInvite(_ users: Set<String>, candidates: Set<String>, slots: Int) -> Bool {
        state.canInvite && !users.isEmpty && users.isSubset(of: candidates) && users.count <= slots
    }

    public func connectionStatus(retrying: Bool, peers: [String]) -> String {
        guard state.ready else { return "接続中" }
        if retrying { return "通信を確認中" }
        guard !peers.isEmpty else { return "参加者を待機中" }
        if peers.allSatisfy({ $0 == "connected" }) { return "通話中" }
        if peers.contains("reconnecting") { return "音声を再接続中" }
        if peers.contains("failed") { return "音声の接続に失敗" }
        return "音声を接続中"
    }
}

/// 参加先の取得中にも拒否できる。遅れて取得できても古い着信には参加しない。
@MainActor @Observable
public final class IncomingControls {
    public private(set) var joining = false
    public private(set) var declining = false
    @ObservationIgnored private var joinTask: Task<Void, Never>?
    @ObservationIgnored private var operation = UUID()

    public init() {}

    @discardableResult
    public func answer<Channel>(system: () -> Bool, load: @escaping @MainActor () async throws -> Channel,
                                current: @escaping @MainActor () -> Bool,
                                join: @escaping @MainActor (Channel) -> Void,
                                report: @escaping @MainActor (Error) -> Void) -> Task<Void, Never>? {
        guard !joining, !declining, !system() else { return nil }
        joining = true
        let id = UUID()
        operation = id
        joinTask = Task {
            defer { if operation == id { joining = false; joinTask = nil } }
            do {
                let channel = try await load()
                guard !Task.isCancelled, operation == id, current() else { return }
                join(channel)
            } catch { if !Task.isCancelled { report(error) } }
        }
        return joinTask
    }

    @discardableResult
    public func decline(system: () -> Bool, reject: @escaping @MainActor () async -> Void) -> Task<Void, Never>? {
        cancel()
        guard !declining, !system() else { return nil }
        declining = true
        return Task { await reject(); declining = false }
    }

    public func cancel() {
        operation = UUID()
        joinTask?.cancel()
        joinTask = nil
        joining = false
    }
}
