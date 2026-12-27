import Foundation
import ZooCore

struct MessageReaction: Codable, Identifiable, Hashable, Sendable {
    let id: String
    let message_id: String
    let user_id: String
    let emoji: String
    var created_at: String?
}

typealias DisplayEmoji = ZooCore.DisplayEmoji

struct MessageDisplayData: Codable, Hashable, Sendable {
    var reactions: [MessageReaction]?
    var emojis: [String: DisplayEmoji] = [:]
    var attachments: [MessageAttachment] = []
    var reply_count: Int? = nil
    var author: Person? = nil
}

extension MessageDisplayData {
    private struct Fields: Decodable {
        var reactions: [MessageReaction]?
        var emojis: [String: DisplayEmoji]?
        var attachments: [MessageAttachment]?
        var reply_count: Int?
        var author: Person?

        private enum CodingKeys: String, CodingKey { case reactions, emojis, attachments, reply_count, author }

        init(from decoder: any Decoder) throws {
            let container = try decoder.container(keyedBy: CodingKeys.self)
            reactions = try? container.decodeIfPresent([MessageReaction].self, forKey: .reactions)
            emojis = try? container.decodeIfPresent([String: DisplayEmoji].self, forKey: .emojis)
            attachments = try? container.decodeIfPresent([MessageAttachment].self, forKey: .attachments)
            reply_count = try? container.decodeIfPresent(Int.self, forKey: .reply_count)
            author = try? container.decodeIfPresent(Person.self, forKey: .author)
        }
    }

    init(from decoder: any Decoder) throws {
        // Electric の JSONB はサーバーの版によって文字列またはオブジェクトで届く。
        let fields: Fields?
        if let raw = try? decoder.singleValueContainer().decode(String.self) {
            fields = try? JSONDecoder().decode(Fields.self, from: Data(raw.utf8))
        } else {
            fields = try? Fields(from: decoder)
        }
        self.init(reactions: fields?.reactions, emojis: fields?.emojis ?? [:], attachments: fields?.attachments ?? [], reply_count: fields?.reply_count)
        author = fields?.author
    }
}

typealias WorkspaceEmoji = ZooCore.WorkspaceEmoji
typealias EmojiAccount = ZooCore.EmojiAccount
