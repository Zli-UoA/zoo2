import Foundation

public struct DisplayEmoji: Codable, Hashable, Sendable {
    public var url: String?
    public var image_id: String?

    public init(url: String? = nil, image_id: String? = nil) {
        self.url = url
        self.image_id = image_id
    }

    public func imageURL(relativeTo server: String) -> URL? {
        Self.assetURL(url, relativeTo: server)
    }

    public static func assetURL(_ raw: String?, relativeTo server: String? = nil) -> URL? {
        guard var path = raw, !path.isEmpty else { return nil }
        if path.hasPrefix("/"), !path.hasPrefix("//"), let server {
            path = server.trimmingCharacters(in: CharacterSet(charactersIn: "/")) + path
        }
        guard let url = URL(string: path), url.scheme?.lowercased() == "https",
              let host = url.host, !host.isEmpty, url.user == nil, url.password == nil else { return nil }
        return url
    }
}
