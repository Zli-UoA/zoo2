import Foundation
import Testing
import ZooCore

@Suite("通話の画面操作")
struct CallControlTests {
    private func joined(direct: Bool = false) -> CallControls {
        var model = CallControls()
        model.send(action: .start(channelID: "room", direct: direct, muted: false, speaker: true))
        model.receive(.ready(capacity: 12))
        return model
    }

    @Test("ミュートの反映を待ってから次の操作を受け付ける")
    func mute() {
        var model = CallControls()
        #expect(model.send(action: .toggleMute) == nil)
        model.send(action: .start(channelID: "room", direct: false, muted: true, speaker: true))
        #expect(model.send(action: .toggleMute) == nil)
        model.receive(.ready(capacity: 3))
        #expect(model.send(action: .toggleMute) == .mute(false))
        #expect(model.send(action: .toggleMute) == nil)
        model.receive(.muteApplied)
        #expect(model.send(action: .toggleMute) == .mute(true))
        #expect(model.send(action: .toggleSpeaker) == .speaker(false))
        #expect(model.state.speakerEnabled)
        model.receive(.speakerApplied(false))
        #expect(!model.state.speakerEnabled)
        model.send(action: .finish)
        model.receive(.speakerApplied(true))
        #expect(!model.state.speakerEnabled && !model.state.muted && !model.state.changingMute)
    }

    @Test("映像の準備中に部屋がSFUへ移ってもカメラを再開しない")
    func camera() {
        var model = joined()
        #expect(model.send(action: .toggleCamera(available: true)) == .startCamera(front: true))
        #expect(model.receive(.room("sfu")) == .stopCamera)
        model.receive(.cameraStarted(front: true))
        #expect(!model.state.cameraOn && !model.state.changingCamera)
        #expect(model.send(action: .toggleCamera(available: true)) == nil)
    }

    @Test("参加済み、本人、呼び出し中の人を候補から除外する")
    func invite() {
        let model = joined()
        let candidates = model.candidates(members: ["me", "a", "b", "c"], userID: "me", present: ["a"], pending: ["b"])
        #expect(candidates == ["c"])
        #expect(model.slots(participants: 4, pending: ["b"]) == 1)
        #expect(model.canInvite(["c"], candidates: candidates, slots: 1))
        #expect(!model.canInvite(["b"], candidates: candidates, slots: 1))
        #expect(!model.canInvite(["c"], candidates: candidates, slots: 0))
        #expect(!joined(direct: true).canInvite(["c"], candidates: candidates, slots: 1))
    }

    @Test("重複招待・二重の取消を止めて部分成功を表示する")
    func invitationProgress() {
        var model = joined()
        let action = CallControls.Action.invite(["b", "a"], candidates: ["a", "b"], slots: 2)
        #expect(model.send(action: action) == .invite(["a", "b"]))
        #expect(model.send(action: action) == nil)
        model.receive(.invited(1, requested: 2))
        model.receive(.invitationSettled)
        #expect(model.state.invitationNotice?.hasPrefix("1人に招待を送りました。残り") == true)
        #expect(model.send(action: .cancelInvitation("invite")) == .cancelInvitation("invite"))
        #expect(model.send(action: .cancelInvitation("invite")) == nil)
        model.receive(.cancellationFailed)
        model.receive(.cancellationSettled("invite"))
        #expect(model.state.invitationError != nil)
        model.send(action: .finish)
        #expect(model.state.invitationError == nil && model.state.cancellingInvitations.isEmpty)
    }

    @Test("着信を拒否したら参加先の応答が遅れても入室しない")
    @MainActor
    func declineWhileLoading() async {
        let incoming = IncomingControls()
        let (stream, source) = AsyncStream.makeStream(of: String.self)
        var joined = false
        let joining = incoming.answer(system: { false }, load: {
            var iterator = stream.makeAsyncIterator()
            return await iterator.next()
        }, current: { true }, join: { _ in joined = true }, report: { _ in Issue.record("取得エラー") })
        #expect(incoming.joining)
        await incoming.decline(system: { false }, reject: {})?.value
        source.yield("room")
        source.finish()
        await joining?.value
        #expect(!joined && !incoming.joining && !incoming.declining)
    }
}
