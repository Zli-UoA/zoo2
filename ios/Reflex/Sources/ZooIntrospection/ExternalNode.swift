import Foundation
import ZooCore

private struct LinkInput: Decodable { let url: String }

struct FixturePreview: PreviewTransport {
    func fetchPreview(_ request: URLRequest, timeout: Duration) async throws -> (Data, HTTPURLResponse) {
        guard let url = request.url, let response = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil,
                                                                   headerFields: ["Content-Type": "text/plain"]) else {
            throw ZooError.invalidResponse
        }
        switch url.path {
        case "/summaly-endpoint": return (Data("/summaly".utf8), response)
        case "/media-proxy-endpoint": return (Data("/media".utf8), response)
        case "/summaly": return (try JSONEncoder().encode(LinkPreviewData(title: "会議資料")), response)
        default: throw ZooError.invalidResponse
        }
    }
}

private struct ShortcutInput: Decodable { let text: String }
private struct WatchInput: Decodable { let action: String; let muted: Bool }
private struct IntegrationState: Encodable {
    let linkPreview: LinkPreviewData?
}

extension WorkspaceHarness: ShortcutHost {
    private var recipient: ShortcutRecipient {
        ShortcutRecipient(id: "me|sakura", personID: "sakura", name: "さくら", username: "sakura")
    }

    var busyCalling: Bool { calls.hasCall || calls.hasInvitation }
    var channelRevocationGenerations: [String: UUID] { [:] }

    func check() throws {
        try Task.checkCancellation()
        guard account.state.userID != nil else { throw ZooError.expiredSession }
    }

    func resolve(_ recipient: ShortcutRecipient) async throws -> Person {
        try check()
        guard recipient == self.recipient else { throw ZooError.invalidResponse }
        return try await directory.resolveMember(id: recipient.personID)
    }

    func directMessage(to person: Person) async throws -> Channel {
        guard person.id == recipient.personID else { throw ZooError.invalidResponse }
        return try await directory.openShortcutDM(to: person)
    }

    func isChannelAccessCurrent(_ id: String, since: [String: UUID]) -> Bool {
        directory.isJoined(id) && account.state.userID != nil
    }

    func openChannel(_ channel: Channel) {
        core.navigation.send(action: .openConversation(channelID: channel.id, directMessage: channel.is_dm))
    }

    func post(_ content: String, channel: Channel) async throws {
        try await chat.shortcut(channelID: channel.id, content: content, draft: false)
    }

    func beginDraft(_ content: String) throws {
        core.navigation.send(action: .selectTab(.directMessages))
    }

    func draftText(in channel: Channel) -> String { chat.draft(channelID: channel.id) }

    func writeDraft(_ content: String, in channel: Channel) async throws {
        try await chat.shortcut(channelID: channel.id, content: content, draft: true)
    }

    func startCall(_ channel: Channel, requiresLiveActivity: Bool) async throws {
        try await calls.startCall(channelID: channel.id)
    }

    func integrations(_ base: Node, previewRoute: ChatRoute?) -> Node {
        var actions = [
            Operation("receiveSurface") { await self.personal.showSurface() },
            Operation("openPush") { await self.push() }
        ]
        if let previewRoute {
            actions.append(Operation("previewLink", ["url": "string"]) { (input: LinkInput) in
                guard let url = MessageLink.safeURL(input.url) else { throw InvalidInput(message: "リンクが不正です。") }
                self.previewURLs[previewRoute] = url
                await self.previews.watch(url, once: true)
            })
        }
        let shortcuts = personal.settings.state.siri == .authorized
        let flow = ShortcutFlow(host: self)
        actions += [
            Operation("shortcutDraft", ["text": "string"], enabled: shortcuts) { (input: ShortcutInput) in
                try await flow.draft(input.text, to: self.recipient)
            },
            Operation("shortcutSend", ["text": "string"], enabled: shortcuts) { (input: ShortcutInput) in
                try await flow.send(input.text, to: self.recipient)
            },
            Operation("shortcutCall", enabled: shortcuts) { try await flow.call(self.recipient) }
        ]
        let link = previewRoute.flatMap { previewURLs[$0] }.flatMap { previews.state(for: $0).data }
        return withWatch(base.adding(state: IntegrationState(linkPreview: link), actions: actions))
    }

    func withWatch(_ base: Node) -> Node {
        guard let id = calls.watchCallID else { return base }
        let options = calls.hasInvitation ? ["answer", "decline"] : ["end", "setMuted"]
        let operation = Operation("watch", ["action": "string", "muted": "boolean"], choices: ["action": options]) {
            (input: WatchInput) in
            let error = await self.watch.perform(requestSession: self.sessionID, requestCall: id,
                                                 session: self.sessionID, call: self.calls.watchCallID) {
                try await self.calls.watchAction(input.action, muted: input.muted)
            }
            if let error { throw InvalidInput(message: error) }
        }
        return base.adding(actions: [operation])
    }

    private func push() async {
        guard let userID = account.state.userID,
              let target = PushDestination(payload: ["user_id": FixtureAccount.userID, "channel_id": DirectoryFixture.general,
                                                     "message_id": DirectoryFixture.reply]) else { return }
        _ = await delivery.consume(target, userID: userID) { [self] target in
            openMessage(channelID: target.channelID, messageID: target.messageID)
        }
    }
}
