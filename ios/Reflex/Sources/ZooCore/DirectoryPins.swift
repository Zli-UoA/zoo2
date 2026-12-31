import Foundation

public struct ChannelPin: Codable, Sendable, Equatable {
    public let channel_id: String
    public let position: Int64

    public init(channel_id: String, position: Int64) {
        self.channel_id = channel_id
        self.position = position
    }
}

extension ChannelPin {
    public init(from decoder: any Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        channel_id = try values.decode(String.self, forKey: .channel_id)
        if let number = try? values.decode(Int64.self, forKey: .position) { position = number; return }
        // Electricの整数列は文字列、RESTの並び順は数値で届く。
        guard let number = Int64(try values.decode(String.self, forKey: .position)) else { throw ZooError.invalidResponse }
        position = number
    }
}

public struct ChannelPins: Codable, Sendable {
    public let pins: [ChannelPin]
    public let version: Int64

    public init(pins: [ChannelPin], version: Int64) {
        self.pins = pins
        self.version = version
    }
}
