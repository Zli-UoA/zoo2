import Foundation

enum MessageLinks {
    static func validID(_ value: String) -> Bool {
        switch value.utf8.count {
        case 32:
            return value.utf8.allSatisfy { (48...57).contains($0) || (65...70).contains($0) || (97...102).contains($0) }
        case 36: return UUID(uuidString: value) != nil
        case 38 where value.hasPrefix("{") && value.hasSuffix("}"):
            return UUID(uuidString: String(value.dropFirst().dropLast())) != nil
        case 45 where value.prefix(9).lowercased() == "urn:uuid:":
            return UUID(uuidString: String(value.dropFirst(9))) != nil
        default: return false
        }
    }

    static func safeURL(_ raw: String) -> URL? {
        guard raw.utf16.count <= 4096, let url = URL(string: raw),
              ["https", "http"].contains(url.scheme?.lowercased() ?? ""),
              url.host?.isEmpty == false, url.user == nil, url.password == nil else { return nil }
        return url
    }

    /// カードやリンクボタンなど、アプリが渡す URL。https だけを通し、認証情報つきの URL は通さない（Web の `safeHref`・`safeUrl`）。
    /// リンクの本文の検証（`safeURL`）は http も通すので、使い分ける。
    static func httpsURL(_ raw: String?) -> URL? {
        guard let raw, raw.utf16.count <= 4096, let url = URL(string: raw), url.scheme?.lowercased() == "https",
              url.host?.isEmpty == false, url.user == nil, url.password == nil else { return nil }
        return url
    }

    static func urls(in document: MfmDocument, previewsOnly: Bool = true) -> [URL] {
        var found: [URL] = []
        var seen = Set<URL>()
        func add(_ raw: String) {
            if let url = safeURL(raw), seen.insert(url).inserted { found.append(url) }
        }
        func visit(_ nodes: [MfmNode]) {
            for node in nodes {
                switch node.kind {
                case .link:
                    if !previewsOnly || !node.source.hasPrefix("?[") { add(node.argument) }
                case .text, .plain, .code, .codeBlock, .math, .mathBlock: break
                default: visit(node.children)
                }
            }
        }
        visit(document.nodes)
        return previewsOnly ? Array(found.prefix(3)) : found
    }

    static func fetchedTargets(in document: MfmDocument, serverURL: String) -> [MessageLink.Target] {
        var seen: Set<String> = []
        return urls(in: document).compactMap { url in
            guard let target = MessageLink.target(url, serverURL: serverURL), !target.invalid,
                  let id = target.messageID ?? target.threadID,
                  seen.insert(target.channelID + "|" + id).inserted else { return nil }
            return target
        }.prefix(3).map { $0 }
    }

    static func channelLabel(_ channel: Channel) -> String {
        channel.is_dm ? "ダイレクトメッセージ" : "#" + channel.channel_name
    }

    static func emptyBodyLabel(_ message: Message) -> String? {
        guard message.content.isEmpty, message.ciphertext == nil, message.epoch == nil else { return nil }
        let label = excerpt(message, encrypted: false)
        return label.isEmpty ? nil : label
    }

    static func excerpt(_ message: Message, encrypted: Bool) -> String {
        if encrypted || message.ciphertext != nil || message.epoch != nil { return "このメッセージは暗号化されています" }
        if hidesBody(message) { return "アプリのメッセージ" }
        let text = MfmDocument(message.content).nodes.map(\.plainText).joined()
        if !text.isEmpty { return String(text.prefix(300)) }
        if message.forwarded_message_ids?.isEmpty == false { return "メッセージを転送しました" }
        let count = message.display_data?.attachments.count ?? 0
        return count > 0 ? "添付ファイル \(count)件" : ""
    }
    /// 本文（`content`）の代わりに、何を描くか。Web の `messageBodySource` と同じ判定で、本文・カード・部品を決める。
    /// - `hidden`: 部品か `app_blocks` のカードを、本文の代わりに描く。`content` は出さない。
    /// - `cards`: 連携カード（`card`）を描く。`content` は出さない。
    /// - `text`: `content` を本文として描く。
    enum BodySource: Equatable {
        case hidden
        case cards([MessageCardData])
        case text
    }

    /// 暗号化チャンネルの行（暗号文か `epoch` がある行）のカードと部品は、暗号文で確かめられないので、本文の代わりにしない。
    static func isEncryptedRow(_ message: Message) -> Bool {
        message.ciphertext != nil || message.epoch != nil
    }

    static func bodySource(_ message: Message) -> BodySource {
        guard !isEncryptedRow(message) else { return .text }
        // 読めない部品（`{}` など）は、ないものとして旧形式の表示に戻す。
        // 本文を隠すフラグは、部品を描く変更で有効にする（描く前に隠すと、何も出ない）。
        if componentFlags(message.components) != nil { return .text }
        if MessageCards.hasCardBlocks(message.app_blocks) { return .hidden }
        if let cards = MessageCards.parse(message.card.map(JSONValue.string)) { return .cards(cards) }
        return .text
    }

    /// 本文のビュー（`content`、空なら代わりの文言）を出すか。本文が空で、添付・転送・アプリの表示・注意書きのどれかがあるときは出さない。
    static func showsTextBody(_ message: Message, source: BodySource, hasAttachments: Bool, hasAppContent: Bool) -> Bool {
        guard source == .text else { return false }
        return !message.content.isEmpty || !(hasAttachments || hasAppContent || message.forwarded_message_ids?.isEmpty == false || message.e2eeNotice != nil)
    }

    static func hidesBody(_ message: Message) -> Bool {
        if let flags = componentFlags(message.components) { return flags & (1 << 15) != 0 }
        if MessageCards.hasCardBlocks(message.app_blocks) { return true }
        return MessageCards.parse(message.card.map(JSONValue.string)) != nil
    }

    /// 部品が読めるときだけ、`flags` を返す。
    static func componentFlags(_ value: JSONValue?) -> Int? {
        guard case .object(let doc) = MessageCards.decode(value), case .array(let components) = doc["components"],
              components.count <= 500, components.contains(where: validComponent) else { return nil }
        if case .number(let flags) = doc["flags"], let flags = Int(exactly: flags) { return flags }
        return 0
    }

    private static func validComponent(_ value: JSONValue) -> Bool {
        guard case .object(let component) = value else { return false }
        if case .number(let type) = component["type"] { return Int(exactly: type) != nil }
        if case .string(let type) = component["type"] {
            return ["action_row", "button", "string_select", "text_input", "user_select", "role_select", "mentionable_select",
                    "channel_select", "section", "text_display", "thumbnail", "media_gallery", "file", "separator", "container",
                    "label", "file_upload", "radio_group", "checkbox_group", "checkbox"].contains(type)
        }
        return false
    }

}
