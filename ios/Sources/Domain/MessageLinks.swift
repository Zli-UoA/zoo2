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
    private static func decoded(_ value: JSONValue?) -> JSONValue? {
        if case .string(let raw) = value { return try? JSONDecoder().decode(JSONValue.self, from: Data(raw.utf8)) }
        return value
    }

    private static func validCard(_ value: JSONValue?) -> Bool {
        guard case .object(let card) = value, case .string(let title) = card["title"],
              !title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, title.utf16.count <= 2000 else { return false }
        for key in ["description", "url", "source", "context", "author", "badge"] {
            if let value = card[key], case .string = value { continue }
            if card[key] != nil { return false }
        }
        if let raw = card["fields"] {
            guard case .array(let fields) = raw, fields.count <= 10 else { return false }
            for raw in fields {
                guard case .object(let field) = raw, case .string(let title) = field["title"], title.utf16.count <= 100,
                      case .string(let value) = field["value"], value.utf16.count <= 4000 else { return false }
                if let url = field["url"], case .string = url { } else if field["url"] != nil { return false }
                for key in ["short", "code"] {
                    if let flag = field[key], case .bool = flag { continue }
                    if field[key] != nil { return false }
                }
            }
        }
        return true
    }

    static func hidesBody(_ message: Message) -> Bool {
        if case .object(let doc) = decoded(message.components), case .array(let components) = doc["components"],
           components.count <= 500, components.contains(where: validComponent) {
            if case .number(let flags) = doc["flags"], let flags = Int(exactly: flags) { return flags & (1 << 15) != 0 }
            return false
        }
        if case .array(let blocks) = decoded(message.app_blocks), blocks.count <= 50,
           blocks.contains(where: { block in
               guard case .object(let block) = block, block["type"] == .string("card") else { return false }
               return validCard(block["card"])
           }) { return true }
        let card = decoded(message.card.map(JSONValue.string))
        if case .object(let object) = card, let cards = object["cards"] {
            guard case .array(let cards) = cards, !cards.isEmpty, cards.count <= 101 else { return false }
            return cards.allSatisfy { validCard($0) }
        }
        return validCard(card)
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
