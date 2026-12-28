import SwiftUI

@MainActor
final class MessageRenderCache {
    private static let retainedNeighborCount = 10
    private(set) var states: [String: MessageRenderState] = [:]
    private var visibleIDs: Set<String> = []

    func state(for id: String) -> MessageRenderState {
        if let state = states[id] { return state }
        let state = MessageRenderState()
        states[id] = state
        return state
    }

    func retain(visibleIDs: [String], orderedIDs: [String]) {
        self.visibleIDs = Set(visibleIDs)
        updateMessages(orderedIDs)
    }

    func updateMessages(_ orderedIDs: [String]) {
        let indices = orderedIDs.indices.filter { visibleIDs.contains(orderedIDs[$0]) }
        guard let first = indices.first, let last = indices.last else {
            let available = Set(orderedIDs)
            evict(except: available)
            return
        }
        // スクロールで戻った際の再読み込みを防ぐため、行ビューの外で上下10件の表示状態を保持する。
        let lower = max(0, first - Self.retainedNeighborCount)
        let upper = min(orderedIDs.count, last + Self.retainedNeighborCount + 1)
        let retained = Set(orderedIDs[lower..<upper])
        evict(except: retained)
    }

    func cancelLoads() {
        for state in states.values { state.cancelLoads() }
    }

    private func evict(except retained: Set<String>) {
        for (id, state) in states where !retained.contains(id) { state.cancelLoads() }
        states = states.filter { retained.contains($0.key) }
    }
}

@Observable @MainActor
final class MessageRenderState {
    let id = UUID()
    @ObservationIgnored private var attachments: [String: AttachmentRenderState] = [:]
    @ObservationIgnored private var mfmState: MfmNativeState?
    @ObservationIgnored private var mfmScope = ""
    @ObservationIgnored private var linkDocument: MfmDocument?

    func links(content: String) -> MfmDocument {
        if let linkDocument, linkDocument.source == content { return linkDocument }
        let document = MfmDocument(content)
        linkDocument = document
        return document
    }

    func mfm(content: String, scope: String = "", knownEmojiCodes: Set<String> = []) -> MfmNativeState {
        if let mfmState, mfmScope == scope, mfmState.document.source == content, mfmState.document.knownEmojiCodes == knownEmojiCodes { return mfmState }
        let state = MfmNativeState(content: content, knownEmojiCodes: knownEmojiCodes)
        mfmState = state
        mfmScope = scope
        return state
    }

    func mfmIfNeeded(content: String, scope: String = "", knownEmojiCodes: Set<String> = []) -> MfmNativeState? {
        guard MessageContent.requiresMfm(content) else { mfmState = nil; return nil }
        return mfm(content: content, scope: scope, knownEmojiCodes: knownEmojiCodes)
    }

    func attachment(_ attachment: MessageAttachment) -> AttachmentRenderState {
        if let state = attachments[attachment.id], state.attachment == attachment { return state }
        attachments[attachment.id]?.cancelLoad()
        let state = AttachmentRenderState(attachment: attachment)
        attachments[attachment.id] = state
        return state
    }

    func retainAttachments(_ ids: Set<String>) {
        for (id, state) in attachments where !ids.contains(id) { state.cancelLoad() }
        attachments = attachments.filter { ids.contains($0.key) }
    }

    func cancelLoads() {
        for state in attachments.values { state.cancelLoad() }
    }
}

struct MessageContentView: View {
    let message: Message
    let workspace: WorkspaceStore
    @Bindable var renderState: MessageRenderState
    let isVisible: Bool
    var showsLinkPreviews = true
    var remoteHost: String? = nil
    @ScaledMetric(relativeTo: .body) private var emojiHeight: CGFloat = 24
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.openURL) private var openURL

    private struct ImageLoadKey: Equatable {
        let stateID: UUID
        let urls: [URL]
        let active: Bool
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Group {
                if let remoteHost {
                    MfmMessageView(message: message, workspace: workspace, isVisible: isVisible,
                                   state: renderState.mfm(content: message.content, scope: workspace.client.serverURL + "|" + workspace.user.id,
                                                          knownEmojiCodes: workspace.knownEmojiCodes(in: message)), remoteHost: remoteHost)
                } else if let mfm = renderState.mfmIfNeeded(content: message.content, scope: workspace.client.serverURL + "|" + workspace.user.id,
                                                   knownEmojiCodes: workspace.knownEmojiCodes(in: message)) {
                    MfmMessageView(message: message, workspace: workspace, isVisible: isVisible,
                                   state: mfm)
                } else {
                    plainBody
                }
            }.accessibilityIdentifier("message-content-\(message.id)")
            if showsLinkPreviews {
                MessageLinkPreviews(message: message, workspace: workspace, document: renderState.links(content: message.content), isVisible: isVisible)
            }
        }
        .environment(\.openURL, OpenURLAction { url in
            if let target = MessageLink.target(url, serverURL: workspace.client.serverURL) {
                guard !target.invalid else { return .discarded }
                Task { _ = await workspace.openMessage(channelID: target.channelID, messageID: target.messageID, threadID: target.threadID) }
                return .handled
            }
            openURL(url)
            return .handled
        })
        .task(id: message.content) {
            // ホームの投稿は投稿に付いた絵文字だけを使うので、Emoji Kitchen の画像は取らない。
            guard message.content.contains(":kitchen_"), !message.id.hasPrefix("home-") else { return }
            await workspace.loadKitchenEmojis(renderState.links(content: message.content).emojiCodes)
        }
        // 同じ本文でも、ワークスペースを復元したら新しいストアで絵文字の解決と画像の監視を始める。
        .id(ObjectIdentifier(workspace))
    }

    @ViewBuilder private var plainBody: some View {
        let body = message.content.isEmpty ? MessageLinks.emptyBodyLabel(message) ?? "添付ファイルまたはアプリのメッセージ" : message.content
        let parts = MessageContent.parse(body, mention: { workspace.mentionIdentity($0, in: message) },
                                         hasName: { workspace.mentionIdentity($0) != nil }) {
            workspace.emojiImageURL(for: $0, message: message)
        }
        let urls = Array(Set(parts.compactMap { part -> URL? in
            if case .emoji(_, let url) = part { return url }
            return nil
        })).sorted { $0.absoluteString < $1.absoluteString }
        let states = Dictionary(uniqueKeysWithValues: urls.map { ($0, workspace.images.state(for: $0)) })
        let images = states.compactMapValues { $0.inlineImage(height: emojiHeight) }
        let labels = parts.reduce(into: [String: String]()) { labels, part in
            if case .emoji(let name, _) = part { labels[name] = workspace.emojiLabel(for: name, message: message) }
        }
        MessageContentText.render(parts, images: images, emojiHeight: emojiHeight,
                                  linkLabels: workspace.linkLabels(in: renderState.links(content: message.content)), emojiLabels: labels)
        .tint(AppDesign.externalLink)
        .task(id: ImageLoadKey(stateID: renderState.id, urls: urls, active: scenePhase == .active)) {
            guard scenePhase == .active, !urls.isEmpty else { return }
            await workspace.images.watch(states, policy: .stored)
        }
    }
}

@MainActor
enum MessageContentText {
    static func render(_ parts: [MessageContent.Part], images: [URL: UIImage], emojiHeight: CGFloat,
                       linkLabels: [String: String] = [:], emojiLabels: [String: String] = [:]) -> Text {
        var runs: [Text] = []
        var text = AttributedString()
        func flush() {
            if !text.characters.isEmpty { runs.append(Text(text)); text = AttributedString() }
        }
        for part in parts {
            switch part {
            case .text(let value): text.append(AttributedString(value))
            case .link(let value, let url):
                var link = AttributedString(linkLabels[url.absoluteString] ?? value)
                link.link = url
                text.append(link)
            case .mention(let value, let isSelf):
                var mention = AttributedString(value)
                mention.foregroundColor = isSelf ? AppDesign.selectionForeground : AppDesign.link
                mention.backgroundColor = isSelf ? AppDesign.selectionBackground : AppDesign.accentBackground
                mention.font = .body.bold()
                text.append(mention)
            case .emoji(let name, let url):
                if let image = images[url] {
                    flush()
                    runs.append(Text(Image(uiImage: image)).baselineOffset(-emojiHeight / 6)
                        .accessibilityLabel(Text(verbatim: emojiLabels[name] ?? name)))
                } else { text.append(AttributedString(emojiLabels[name] ?? name)) }
            }
        }
        flush()
        return joined(runs[...])
    }

    private static func joined(_ runs: ArraySlice<Text>) -> Text {
        guard runs.count > 1 else { return runs.first ?? Text(verbatim: "") }
        // 入れ子を二分し、上限近い本文でも Text の再帰深度を対数に抑える。
        let middle = runs.index(runs.startIndex, offsetBy: runs.count / 2)
        return Text("\(joined(runs[..<middle]))\(joined(runs[middle...]))")
    }
}

enum MessageLink {
    struct Target: Hashable { let channelID: String; let messageID: String?; let threadID: String?; var invalid = false }
    static func url(serverURL: String, channelID: String, messageID: String? = nil, threadID: String? = nil) -> URL? {
        guard var parts = URLComponents(string: serverURL), ["http", "https"].contains(parts.scheme?.lowercased() ?? ""),
              parts.host?.isEmpty == false, parts.user == nil, parts.password == nil,
              MessageLinks.validID(channelID),
              [messageID, threadID].compactMap({ $0 }).allSatisfy({ MessageLinks.validID($0) }) else { return nil }
        parts.path = "/channels/" + channelID
        let query = [threadID.map { URLQueryItem(name: "thread", value: $0) }, messageID.map { URLQueryItem(name: "message", value: $0) }].compactMap { $0 }
        parts.queryItems = query.isEmpty ? nil : query
        parts.fragment = nil
        return parts.url
    }
    static func target(_ url: URL, serverURL: String) -> Target? {
        guard let server = URL(string: serverURL), url.scheme?.lowercased() == server.scheme?.lowercased(),
              ["http", "https"].contains(url.scheme?.lowercased() ?? ""), url.user == nil, url.password == nil,
              url.host?.lowercased() == server.host?.lowercased(),
              (url.port ?? (url.scheme?.lowercased() == "https" ? 443 : 80)) == (server.port ?? (server.scheme?.lowercased() == "https" ? 443 : 80)) else { return nil }
        let path = url.pathComponents
        guard path.count == 3, path[1] == "channels", MessageLinks.validID(path[2]) else { return nil }
        let query = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
        func id(_ key: String) -> String? {
            guard var value = query.first(where: { $0.name == key })?.value else { return nil }
            // Web のルーターが数値に見える ID を JSON 文字列として保存したリンクにも対応する。
            if value.hasPrefix("\""), value.hasSuffix("\"") {
                value = String(value.dropFirst().dropLast())
            }
            return MessageLinks.validID(value) ? value : nil
        }
        let invalid = ["message", "thread"].contains { key in query.contains { $0.name == key } && id(key) == nil }
        return Target(channelID: path[2], messageID: id("message"), threadID: id("thread"), invalid: invalid)
    }
}
