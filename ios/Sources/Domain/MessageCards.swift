import Foundation

/// 連携カード（`messages.card`、`app_blocks` のカード、`app_unfurls` のカード）。
/// 検証と上限は Web の `parseMessageCard`（`frontend/src/components/chat/messages/MessageCard.tsx`）と同じ。
struct MessageCardData: Hashable, Sendable {
    struct Field: Hashable, Sendable {
        var title: String
        var value: String
        var url: String?
        var short = false
        var code = false
    }

    var title: String
    var description = ""
    var url = ""
    var source = ""
    var context = ""
    var author = ""
    var badge = ""
    /// `0xRRGGBB`。`color` が good・warning・danger か 6 桁の 16 進のときだけ入る。
    var accent: UInt32?
    var fields: [Field] = []

    var hasFooter: Bool { !source.isEmpty || !context.isEmpty || !badge.isEmpty }
}

/// `app_blocks`（旧形式）の 1 ブロック。操作のブロック（button・input・select）は、アプリがあるとき操作できる（`LegacyBlocksView`）。
enum AppBlock: Hashable, Sendable {
    case card(MessageCardData)
    case text(String)
    case button(label: String, actionID: String, value: String?)
    case input(label: String, actionID: String, required: Bool)
    case select(label: String, actionID: String, options: [String])

    /// 操作のブロックを、部品（`ComponentControlView` で描ける形）にする。カードと文章は `nil`。
    /// 旧形式の入力は `required` を明示したときだけ必須（部品の既定は必須なので、明示して上書きする）。
    var control: Component? {
        switch self {
        case .card, .text: return nil
        case .button(let label, let actionID, let value):
            var fields: [String: JSONValue] = ["type": .number(Double(ComponentType.button)), "custom_id": .string(actionID),
                                               "label": .string(label), "style": .number(2), "legacy": .bool(true)]
            if let value { fields["value"] = .string(value) }
            return Component(type: ComponentType.button, fields: fields)
        case .input(_, let actionID, let required):
            return Component(type: ComponentType.textInput, fields: [
                "type": .number(Double(ComponentType.textInput)), "custom_id": .string(actionID), "required": .bool(required),
                "max_length": .number(4000), "legacy": .bool(true)])
        case .select(let label, let actionID, let options):
            return Component(type: ComponentType.stringSelect, fields: [
                "type": .number(Double(ComponentType.stringSelect)), "custom_id": .string(actionID), "placeholder": .string(label), "legacy": .bool(true),
                "options": .array(options.prefix(100).map { .object(["label": .string($0), "value": .string($0)]) })])
        }
    }

    var label: String? {
        switch self {
        case .card, .text: nil
        case .button(let label, _, _), .input(let label, _, _), .select(let label, _, _): label
        }
    }
}

/// `app_unfurls` の 1 件。`components` が読めるときは、`card` を使わない。
struct AppUnfurl: Hashable, Sendable {
    var appID: String
    var name: String
    var url: String?
    /// `document` が読めるときは、`card` は使わない。
    var card: MessageCardData?
    var document: ComponentDocument?
}

struct AppFile: Hashable, Sendable {
    var id: String
    var name: String
}

/// 投稿に付くアプリの表示（`app_blocks`・`app_unfurls`・`app_attachments`）。暗号化チャンネルの行には出さない。
struct MessageAppContent: Sendable {
    var document: ComponentDocument?
    var blocks: [AppBlock] = []
    var unfurls: [AppUnfurl] = []
    var files: [AppFile] = []

    init(_ message: Message) {
        guard !MessageLinks.isEncryptedRow(message) else { return }
        document = MessageComponents.parse(message.components)
        // 部品が読めるときは、旧形式のブロックを使わない（Web の `MessageAppContent`）。
        if document == nil { blocks = MessageCards.blocks(message.app_blocks) }
        unfurls = MessageCards.unfurls(message.app_unfurls).filter { $0.card != nil || $0.document != nil }
        files = MessageCards.files(message.app_attachments)
    }

    var isEmpty: Bool { document == nil && blocks.isEmpty && unfurls.isEmpty && files.isEmpty }
}

enum MessageCards {
    static let maximumCards = 101
    static let maximumBlocks = 50

    /// 保存した JSON（文字列か値）を読む。読めなければ nil。
    static func decode(_ value: JSONValue?) -> JSONValue? {
        if case .string(let raw) = value {
            guard !raw.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
            return try? JSONDecoder().decode(JSONValue.self, from: Data(raw.utf8))
        }
        return value
    }

    /// `card` の列。`{"cards":[...]}` か、1 枚のカードそのもの。1 枚でも壊れていれば全体を読めないものとする。
    static func parse(_ value: JSONValue?) -> [MessageCardData]? {
        guard let value = decode(value) else { return nil }
        if case .object(let object) = value, let list = object["cards"] {
            guard case .array(let cards) = list, !cards.isEmpty, cards.count <= maximumCards else { return nil }
            let parsed = cards.compactMap { parseCard($0) }
            return parsed.count == cards.count ? parsed : nil
        }
        return parseCard(value).map { [$0] }
    }

    static func parseCard(_ value: JSONValue?) -> MessageCardData? {
        guard case .object(let object) = value, case .string(let title) = object["title"],
              !title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, title.utf16.count <= 2000 else { return nil }
        var card = MessageCardData(title: title)
        for key in ["description", "url", "source", "context", "author", "badge"] {
            guard let raw = object[key] else { continue }
            guard case .string(let text) = raw else { return nil }
            switch key {
            case "description": card.description = text
            case "url": card.url = text
            case "source": card.source = text
            case "context": card.context = text
            case "author": card.author = text
            default: card.badge = text
            }
        }
        if case .string(let color) = object["color"] { card.accent = accent(color) }
        if let raw = object["fields"] {
            guard case .array(let fields) = raw, fields.count <= 10 else { return nil }
            for raw in fields {
                guard case .object(let field) = raw, case .string(let title) = field["title"], title.utf16.count <= 100,
                      case .string(let value) = field["value"], value.utf16.count <= 4000 else { return nil }
                var parsed = MessageCardData.Field(title: title, value: value)
                if let url = field["url"] {
                    guard case .string(let text) = url else { return nil }
                    parsed.url = text
                }
                for key in ["short", "code"] {
                    guard let flag = field[key] else { continue }
                    guard case .bool(let on) = flag else { return nil }
                    if key == "short" { parsed.short = on } else { parsed.code = on }
                }
                card.fields.append(parsed)
            }
        }
        return card
    }

    /// `good`・`warning`・`danger` と、`#` 付きでも付かなくてもよい 6 桁の 16 進。
    static func accent(_ value: String) -> UInt32? {
        switch value {
        case "good": return 0x2EB886
        case "warning": return 0xDAA038
        case "danger": return 0xA30200
        default:
            let hex = value.hasPrefix("#") ? String(value.dropFirst()) : value
            guard hex.utf8.count == 6, hex.utf8.allSatisfy({ (48...57).contains($0) || (65...70).contains($0) || (97...102).contains($0) }) else { return nil }
            return UInt32(hex, radix: 16)
        }
    }

    /// `app_blocks`。配列だけを読み、読めないブロックは捨てる（Web の `parseBlocks`）。
    static func blocks(_ value: JSONValue?) -> [AppBlock] {
        guard case .array(let blocks) = decode(value), blocks.count <= maximumBlocks else { return [] }
        return blocks.compactMap { raw in
            guard case .object(let block) = raw, case .string(let type) = block["type"] else { return nil }
            switch type {
            case "card": return parseCard(block["card"]).map(AppBlock.card)
            case "text":
                guard case .string(let text) = block["text"] else { return nil }
                return .text(text)
            case "button", "input", "select":
                guard case .string(let actionID) = block["action_id"], case .string(let label) = block["label"] else { return nil }
                if type == "select" {
                    guard case .array(let options) = block["options"] else { return nil }
                    let names = options.compactMap { if case .string(let name) = $0 { name } else { nil } }
                    guard names.count == options.count else { return nil }
                    return .select(label: label, actionID: actionID, options: names)
                }
                if type == "button" {
                    var value: String?
                    if case .string(let text) = block["value"] { value = text }
                    return .button(label: label, actionID: actionID, value: value)
                }
                var required = false
                if case .bool(true) = block["required"] { required = true }
                return .input(label: label, actionID: actionID, required: required)
            default: return nil
            }
        }
    }

    static func hasCardBlocks(_ value: JSONValue?) -> Bool {
        blocks(value).contains { if case .card = $0 { true } else { false } }
    }

    /// `app_unfurls`。`app_id` と `name` が文字列のものだけを読む。
    static func unfurls(_ value: JSONValue?) -> [AppUnfurl] {
        guard case .array(let list) = decode(value) else { return [] }
        return list.compactMap { raw in
            guard case .object(let object) = raw, case .string(let id) = object["app_id"],
                  case .string(let name) = object["name"] else { return nil }
            var url: String?
            if case .string(let text) = object["url"] { url = text }
            let document = MessageComponents.parse(object["components"])
            return AppUnfurl(appID: id, name: name, url: url, card: document == nil ? parseCard(object["card"]) : nil, document: document)
        }
    }

    /// `app_attachments`。`id` と `name` が文字列のものだけを読む。
    static func files(_ value: JSONValue?) -> [AppFile] {
        guard case .array(let list) = decode(value) else { return [] }
        return list.compactMap { raw in
            guard case .object(let object) = raw, case .string(let id) = object["id"],
                  case .string(let name) = object["name"] else { return nil }
            return AppFile(id: id, name: name)
        }
    }
}
