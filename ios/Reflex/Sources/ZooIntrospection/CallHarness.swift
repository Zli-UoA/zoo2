import Foundation
import ZooCore

@MainActor
final class CallHarness {
    private struct State: Encodable {
        let call: CallControls.State
        let incomingCall: String?
        let callParticipants: [String]
        let callInvitations: [String]
        let callStatus: String?
        let canRetryCall: Bool
    }
    private struct User: Decodable { let userID: String }
    private struct Quality: Decodable { let quality: String }

    private var controls = CallControls()
    private let incoming = IncomingControls()
    private var invitation: String?
    private var retry: CallControls.State?
    private var pending: Set<String> = []
    private var participants: [String] = []
    private let directory: DirectoryHarness

    init(directory: DirectoryHarness) { self.directory = directory }

    private func canStart(_ id: String) -> Bool {
        directory.isJoined(id) && directory.channel(id: id)?.canCall == true
    }

    private let levels = ["high", "medium", "low"]
    private(set) var watchCallID: UUID?
    var hasInvitation: Bool { invitation != nil }
    var showingCall: Bool { controls.state.showingCall }
    var hasCall: Bool { controls.state.channelID != nil }

    func startCall(channelID: String) async throws {
        guard !hasCall, invitation == nil else { throw InvalidInput(message: "別の通話や着信があります。") }
        guard canStart(channelID) else { throw InvalidInput(message: "この会話では通話できません。") }
        start(channelID: channelID)
    }

    private func start(channelID: String, muted: Bool = false, speaker: Bool = false) {
        if watchCallID == nil { watchCallID = UUID() }
        let direct = directory.channel(id: channelID)?.is_dm == true
        controls.send(action: .start(channelID: channelID, direct: direct, muted: muted, speaker: speaker))
        controls.receive(.room("mesh"))
        controls.receive(.ready(capacity: 6))
        participants = ["me"]
        retry = nil
    }

    private func finish(interrupted: Bool = false) {
        watchCallID = nil
        retry = interrupted ? controls.state : nil
        controls.send(action: .finish)
        if !interrupted { controls.send(action: .present(false)) }
        participants = []
        pending = []
    }

    private func send(_ action: CallControls.Action) {
        switch controls.send(action: action) {
        case .mute: controls.receive(.muteApplied)
        case .speaker(let value): controls.receive(.speakerApplied(value))
        case .startCamera(let front):
            controls.receive(.cameraStarted(front: front))
            controls.receive(.cameraSettled)
        default: break
        }
    }

    private func answer() async {
        guard let invitation else { return }
        await incoming.answer(system: { false }, load: { invitation },
                              current: { self.invitation == invitation && !self.hasCall },
                              join: { channelID in
                                  self.invitation = nil
                                  self.start(channelID: channelID)
                                  self.participants.append("sakura")
                              }, report: { _ in })?.value
    }

    private func decline() async {
        await incoming.decline(system: { false }, reject: {
            self.invitation = nil
            self.watchCallID = nil
        })?.value
    }

    func watchAction(_ action: String, muted: Bool) async throws {
        switch action {
        case "answer" where invitation != nil: await answer()
        case "decline" where invitation != nil: await decline()
        case "end" where hasCall: finish()
        case "setMuted" where controls.state.ready:
            if muted != controls.state.muted { send(.toggleMute) }
        default: throw InvalidInput(message: "通話の状態が変わりました。再読み込みしてください。")
        }
    }

    func reconcile() {
        if let id = controls.state.channelID, !canStart(id) { finish() }
        if let id = invitation, !canStart(id) {
            invitation = nil
            watchCallID = nil
        }
        if let id = retry?.channelID, !canStart(id) { retry = nil }
    }

    func node(_ base: Node, channelID: String?) -> Node {
        var actions: [Operation] = []
        if showingCall, controls.state.sheet == nil {
            actions.append(Operation("hideCall") { self.send(.present(false)) })
        }
        if invitation != nil {
            actions += [
                Operation("answerCall") { await self.answer() },
                Operation("declineCall") { await self.decline() }
            ]
        } else if hasCall {
            actions += activeOperations()
        } else {
            if let retry, let id = retry.channelID {
                actions.append(Operation("retryCall") {
                    self.start(channelID: id, muted: retry.muted, speaker: retry.speakerEnabled)
                })
            }
            if let channelID, canStart(channelID), base.name == "conversation" || base.name == "thread" {
                actions += [
                    Operation("startCall") { self.start(channelID: channelID) },
                    Operation("receiveCall") {
                        self.watchCallID = UUID()
                        self.invitation = channelID
                    }
                ]
            }
        }
        let peers = participants.filter { $0 != "me" }.map { _ in "connected" }
        let state = State(call: controls.state, incomingCall: invitation, callParticipants: participants,
                          callInvitations: pending.sorted(),
                          callStatus: hasCall ? controls.connectionStatus(retrying: false, peers: peers) : nil,
                          canRetryCall: retry != nil)
        return base.adding(state: state, actions: actions)
    }

    private func activeOperations() -> [Operation] {
        let state = controls.state
        guard state.showingCall else { return [Operation("showCall") { self.send(.present(true)) }] }
        var actions = [Operation("interruptCall") { self.finish(interrupted: true) }]
        if state.sheet == nil {
            actions += [
                Operation("endCall") { self.finish() },
                Operation("toggleMute") { self.send(.toggleMute) },
                Operation("toggleSpeaker") { self.send(.toggleSpeaker) },
                Operation("toggleCamera") { self.send(.toggleCamera(available: true)) },
                Operation("showCallParticipants") { self.send(.sheet(.participants)) },
                Operation("showCallConnection") { self.send(.sheet(.connection)) }
            ]
            if state.cameraOn {
                actions.append(Operation("switchCamera") { self.send(.switchCamera(available: true)) })
            }
        } else {
            actions.append(Operation("closeCallSheet") { self.send(.sheet(nil)) })
        }
        if state.sheet == .connection {
            actions.append(Operation("setCallQuality", ["quality": "high|medium|low"], choices: ["quality": levels]) {
                (input: Quality) in
                if let index = self.levels.firstIndex(of: input.quality) { self.send(.quality(index)) }
            })
        }
        if !state.direct {
            if state.sheet == nil {
                actions.append(Operation("showCallInvite") { self.send(.sheet(.invite)) })
            }
            if state.sheet == .invite, let id = state.channelID {
                let members = directory.callMembers(id).filter { !$0.is_bot && !$0.is_deactivated }
                let candidates = controls.candidates(members: members.map(\.id), userID: directory.user.id,
                                                     present: participants, pending: pending.sorted())
                let slots = controls.slots(participants: participants.count, pending: pending)
                actions.append(Operation("inviteToCall", ["userID": "string"], choices: ["userID": candidates.sorted()]) {
                    (input: User) in
                    let action = CallControls.Action.invite([input.userID], candidates: candidates, slots: slots)
                    guard case .invite(let ids) = self.controls.send(action: action) else { return }
                    self.pending.formUnion(ids)
                    self.controls.receive(.invited(ids.count, requested: ids.count))
                    self.controls.receive(.invitationSettled)
                    self.send(.sheet(nil))
                })
            }
            if state.sheet == nil, !pending.isEmpty {
                actions.append(Operation("cancelCallInvite", ["userID": "string"], choices: ["userID": pending.sorted()]) {
                    (input: User) in
                    guard case .cancelInvitation(let id) = self.controls.send(action: .cancelInvitation(input.userID)) else { return }
                    self.pending.remove(id)
                    self.controls.receive(.cancellationSettled(id))
                })
            }
        }
        return actions
    }
}
