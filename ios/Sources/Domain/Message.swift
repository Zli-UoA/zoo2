import Foundation

struct Message: Codable, Identifiable, Hashable, Sendable {
    let id: String
    var user_id: String
    var channel_id: String
    var content: String
    var created_at: String
    var updated_at: String?
    var deleted_at: String?
    var parent_id: String?
    var card: String?
    var display_data: MessageDisplayData?
    /// 暗号化チャンネルのメッセージ（`content` は空）。Shape は jsonb を JSON か文字列で、bigint を文字列で配る。
    var ciphertext: CiphertextText? = nil
    var epoch: ShapeInteger? = nil
    var revision: ShapeInteger? = nil
    var kind: String? = nil
    /// 復号できなかった理由や、送信者についての注意書き。表示だけに使い、保存も送信もしない。
    var e2eeNotice: String? = nil
    /// `e2eeNotice` のくわしい説明。あれば、注意の横の ⓘ をタップしたときに出す。表示専用。
    var e2eeNoticeDetail: String? = nil
    /// 復号した本文の `mentions`（暗号化チャンネルで、メンションとして表示してよい `@name` を決める）。表示専用。
    var e2eeMentions: DecryptedMentions? = nil
    /// 暗号化に切り替える前の平文のメッセージ（暗号文も `epoch` もない行）。本文はそのまま出し、編集させない。表示専用。
    var e2eeLegacy = false
    var components: JSONValue? = nil
    var app_blocks: JSONValue? = nil
    var forwarded_message_ids: [String]? = nil
    /// アプリが付けたリンクの展開（`[{app_id, name, url, card, components}]`）と添付ファイル（`[{id, name}]`）。
    /// Shape は text の列で、JSON の文字列を配る。表示専用で、暗号化チャンネルの行には入らない。
    var app_unfurls: JSONValue? = nil
    var app_attachments: JSONValue? = nil
    /// 部品の操作を送るアプリ。Webhook と Slack の取り込みにはなく、その場合の操作部品は押せない状態で出す。
    var app_origin_id: String? = nil
    var mcp_app_name: String? = nil

    func forwardSourceIDs(inEncryptedChannel encrypted: @autoclosure () -> Bool) -> [String] {
        guard let ids = forwarded_message_ids, !ids.isEmpty, deleted_at == nil,
              !e2eeLegacy, ciphertext == nil, epoch == nil, !encrypted() else { return [] }
        return ids
    }

    var date: Date? { ZooDate.parse(created_at) }

    enum CodingKeys: String, CodingKey {
        case id, user_id, channel_id, content, created_at, updated_at, deleted_at, parent_id, card, display_data
        case ciphertext, epoch, revision, kind
        case components, app_blocks, forwarded_message_ids
        case app_unfurls, app_attachments, app_origin_id, mcp_app_name
    }
}

extension Message {
    private enum ShapeCodingKeys: String, CodingKey { case message_kind }

    init(from decoder: any Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        id = try values.decode(String.self, forKey: .id)
        user_id = try values.decode(String.self, forKey: .user_id)
        channel_id = try values.decode(String.self, forKey: .channel_id)
        content = try values.decode(String.self, forKey: .content)
        created_at = try values.decode(String.self, forKey: .created_at)
        updated_at = try values.decodeIfPresent(String.self, forKey: .updated_at)
        deleted_at = try values.decodeIfPresent(String.self, forKey: .deleted_at)
        parent_id = try values.decodeIfPresent(String.self, forKey: .parent_id)
        card = try values.decodeIfPresent(String.self, forKey: .card)
        display_data = try values.decodeIfPresent(MessageDisplayData.self, forKey: .display_data)
        ciphertext = try values.decodeIfPresent(CiphertextText.self, forKey: .ciphertext)
        epoch = try values.decodeIfPresent(ShapeInteger.self, forKey: .epoch)
        revision = try values.decodeIfPresent(ShapeInteger.self, forKey: .revision)
        components = try values.decodeIfPresent(JSONValue.self, forKey: .components)
        app_blocks = try values.decodeIfPresent(JSONValue.self, forKey: .app_blocks)
        app_unfurls = try values.decodeIfPresent(JSONValue.self, forKey: .app_unfurls)
        app_attachments = try values.decodeIfPresent(JSONValue.self, forKey: .app_attachments)
        app_origin_id = try values.decodeIfPresent(String.self, forKey: .app_origin_id)
        mcp_app_name = try values.decodeIfPresent(String.self, forKey: .mcp_app_name)
        if let raw = try? values.decode(String.self, forKey: .forwarded_message_ids) {
            forwarded_message_ids = try JSONDecoder().decode([String]?.self, from: Data(raw.utf8))
        } else { forwarded_message_ids = try values.decodeIfPresent([String].self, forKey: .forwarded_message_ids) }
        let shape = try decoder.container(keyedBy: ShapeCodingKeys.self)
        kind = try shape.decodeIfPresent(String.self, forKey: .message_kind)
            ?? values.decodeIfPresent(String.self, forKey: .kind)
    }
}

/// `ciphertext` の列。文字列ならそのまま、JSON のオブジェクトなら JSON の文字列にする。
struct CiphertextText: Codable, Hashable, Sendable {
    let value: String

    init(_ value: String) { self.value = value }

    init(from decoder: any Decoder) throws {
        let single = try decoder.singleValueContainer()
        if let text = try? single.decode(String.self) { value = text; return }
        let json = try single.decode(JSONValue.self)
        value = String(decoding: try JSONEncoder().encode(json), as: UTF8.self)
    }

    func encode(to encoder: any Encoder) throws {
        var single = encoder.singleValueContainer()
        try single.encode(value)
    }
}

/// bigint の列（`epoch`、`revision`）。Shape は文字列で、REST は数値で返すので、どちらも読む。
struct ShapeInteger: Codable, Hashable, Sendable {
    let value: UInt64

    init(_ value: UInt64) { self.value = value }

    init(from decoder: any Decoder) throws {
        let single = try decoder.singleValueContainer()
        if let number = try? single.decode(UInt64.self) { value = number; return }
        guard let text = try? single.decode(String.self), let number = UInt64(text) else { throw ZooError.invalidResponse }
        value = number
    }

    func encode(to encoder: any Encoder) throws {
        var single = encoder.singleValueContainer()
        try single.encode(value)
    }
}

/// 復号した `mentions`（暗号化メッセージ）。本文に `@name` があっても、ここにないものはメンションとして表示しない。
struct DecryptedMentions: Hashable, Sendable {
    var userIDs: Set<String> = []
    var channel = false
    var here = false
}
