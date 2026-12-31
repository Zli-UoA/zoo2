import Foundation
import ZooCore

struct ForwardSource: Decodable, Sendable {
    let message: Message
    let channelLabel: String
    let hasForwards: Bool
    struct Participant: Decodable, Sendable {
        let id: String
        let user_name: String
        let display_name: String
    }
    var dmParticipants: [Participant] = []

    func channelLabel(for viewerID: String) -> String {
        let names = dmParticipants.filter { $0.id != viewerID }
            .map { $0.display_name.isEmpty ? $0.user_name : $0.display_name }.filter { !$0.isEmpty }
        return names.isEmpty ? channelLabel : "DM（" + names.joined(separator: "、") + "）"
    }
}

extension ForwardSource {
    private enum CodingKeys: String, CodingKey { case channel_name, is_dm, has_forwards, dm_participants }

    init(from decoder: any Decoder) throws {
        var message = try Message(from: decoder)
        // 転送元の投稿者・絵文字・添付は、通常の投稿の display_data と同じ形で直下に入る。
        message.display_data = try MessageDisplayData(from: decoder)
        self.message = message
        let values = try decoder.container(keyedBy: CodingKeys.self)
        if try values.decode(Bool.self, forKey: .is_dm) {
            channelLabel = "ダイレクトメッセージ"
            dmParticipants = try values.decodeIfPresent([Participant].self, forKey: .dm_participants) ?? []
        } else { channelLabel = "#" + (try values.decode(String.self, forKey: .channel_name)) }
        hasForwards = try values.decode(Bool.self, forKey: .has_forwards)
    }
}

enum ForwardResolution: Decodable, Sendable {
    case message(ForwardSource), deleted, unavailable

    var messageID: String? {
        if case .message(let source) = self { source.message.id } else { nil }
    }

    private enum CodingKeys: String, CodingKey { case status }
    private enum Status: String, Decodable { case ok, deleted, unavailable }

    init(from decoder: any Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        switch try values.decode(Status.self, forKey: .status) {
        case .ok: self = .message(try ForwardSource(from: decoder))
        case .deleted: self = .deleted
        case .unavailable: self = .unavailable
        }
    }

    var lifetime: Duration {
        switch self {
        case .message: .seconds(60)
        case .deleted: .seconds(300)
        case .unavailable: .seconds(30)
        }
    }
}

extension ForwardResolution: ForwardResult {}
typealias ForwardedMessages = ForwardStore<ForwardResolution>
