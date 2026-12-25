import Foundation

/// ホーム（ActivityPub）のタイムラインの種類。Web・Android と同じ 3 つ。
enum HomeTimelineKind: String, CaseIterable, Identifiable, Sendable {
    case home, local, social

    var id: String { rawValue }

    var title: String {
        switch self {
        case .home: "ホーム"
        case .local: "ローカル"
        case .social: "ソーシャル"
        }
    }
}

/// 投稿・表示名に使うカスタム絵文字（`/api/home` の `emojis`・`actor_emojis`）。
struct HomeEmoji: Codable, Hashable, Sendable {
    let name: String
    var url: String? = nil
    var image_id: String? = nil
    var local: Bool? = nil

    /// 連合の絵文字は、サーバーが取り込んだ画像（`emoji-images`）だけを表示する（Web の `ActivityPubEmoji` と同じ）。
    var path: String? {
        if local == true, let url, url.hasPrefix("https://") || (url.hasPrefix("/") && !url.hasPrefix("//")) { return url }
        guard let image_id, HomePost.isImageID(image_id) else { return nil }
        return "/api/activitypub/emoji-images/\(image_id)"
    }
}

struct HomeAvatar: Codable, Hashable, Sendable {
    let image_id: String

    func proxyURL(server: String) -> URL? {
        guard HomePost.isImageID(image_id) else { return nil }
        return DisplayEmoji.assetURL("/api/activitypub/emoji-images/\(image_id)", relativeTo: server)
    }
}

/// 連合の投稿の画像と、ホームに投稿した画像（`/api/home/images/{id}`）。
struct HomeMedia: Codable, Hashable, Sendable {
    let url: String
    var name: String? = nil
    var media_type: String = ""
    var description: String? = nil
    var image_id: String? = nil
    var is_sensitive: Bool? = nil
    var width: Int? = nil
    var height: Int? = nil

    /// 表示に使う URL。Web と同じく、連合の画像はサーバーの中継（`media-images`）だけを使い、
    /// ホームの画像は `/api/home/images/{id}` だけを使う。それ以外は https の画像以外の形式だけを許す。
    func displayURL(server: String) -> URL? {
        if let image_id, HomePost.isImageID(image_id) {
            return DisplayEmoji.assetURL("/api/activitypub/media-images/\(image_id)", relativeTo: server)
        }
        if HomeMedia.isHomeImagePath(url) { return DisplayEmoji.assetURL(url, relativeTo: server) }
        // 画像（種類が空のものを含む）は、中継を通さずに外部から取らない。
        guard !isImage else { return nil }
        return DisplayEmoji.assetURL(url)
    }

    /// 一覧に出す縮小版。ホームの画像だけがサーバーの縮小版を持つ。
    func thumbnailURL(server: String) -> URL? {
        guard HomeMedia.isHomeImagePath(url), let base = displayURL(server: server) else { return displayURL(server: server) }
        return base.appending(queryItems: [URLQueryItem(name: "thumbnail", value: "true")])
    }

    var isImage: Bool { media_type.isEmpty || media_type.hasPrefix("image/") }

    static func isHomeImagePath(_ path: String) -> Bool {
        let prefix = "/api/home/images/"
        guard path.hasPrefix(prefix) else { return false }
        let id = path.dropFirst(prefix.count)
        return !id.isEmpty && id.allSatisfy { $0.isHexDigit || $0 == "-" }
    }
}

struct HomeReaction: Codable, Hashable, Sendable {
    let reaction: String
    var wire_reaction: String? = nil
    var emoji: HomeEmoji? = nil
    var count: Int = 0
    var selected: Bool = false
    var can_react: Bool? = nil

    /// `ReactionGlyph` に渡す表記。連合のカスタム絵文字は `apub:<画像ID>:<名前>`。
    var glyph: String {
        if let emoji, emoji.local != true, let id = emoji.image_id, HomePost.isImageID(id) { return "apub:\(id):\(emoji.name)" }
        return reaction
    }

    var key: String { "\(wire_reaction ?? reaction):\(emoji?.image_id ?? "")" }
}

/// 引用元の投稿（`quote.post`）。
struct HomeQuotedPost: Codable, Hashable, Sendable {
    var user_id: String? = nil
    var remoteHost: String? { user_id.flatMap { URL(string: $0)?.host } }
    let id: String
    var remote: Bool? = nil
    var content: String = ""
    var user_name: String = ""
    var display_name: String = ""
    var created_at: String = ""
    var emojis: [HomeEmoji]? = nil
    var actor_emojis: [HomeEmoji]? = nil
    var avatar: HomeAvatar? = nil
    var avatar_url: String? = nil
    var media: [HomeMedia]? = nil
}

struct HomeQuote: Codable, Hashable, Sendable {
    let uri: String
    var local: Bool? = nil
    var post: HomeQuotedPost? = nil
}

/// 返信先の投稿（`parent`）。入れ子にしないため、表示に使う項目だけを持つ。
struct HomeParentPost: Codable, Hashable, Sendable {
    var user_id: String? = nil
    var remoteHost: String? { user_id.flatMap { URL(string: $0)?.host } }
    let id: String
    var user_name: String = ""
    var display_name: String = ""
    var content: String = ""
    var emojis: [HomeEmoji]? = nil
    var media: [HomeMedia]? = nil
    var attachments: [MessageAttachment]? = nil
    var quote: HomeQuote? = nil
    var channel_id: String? = nil
}

/// `/api/home`・`/api/home/entries` の 1 行。通常の投稿とリポストは `entry_id` で区別する。
struct HomePost: Codable, Hashable, Identifiable, Sendable {
    let id: String
    var user_id: String
    var user_name: String
    var display_name: String
    var content: String
    var created_at: String
    var apub: Bool? = nil
    var visibility: String? = nil
    var channel_id: String? = nil
    var channel_name: String? = nil
    var remote: Bool? = nil
    var url: String? = nil
    var likes: Int? = nil
    var liked: Bool? = nil
    var entry_id: String? = nil
    var parent_id: String? = nil
    var parent: HomeParentPost? = nil
    var attachments: [MessageAttachment]? = nil
    var emojis: [HomeEmoji]? = nil
    var actor_emojis: [HomeEmoji]? = nil
    var avatar: HomeAvatar? = nil
    var avatar_url: String? = nil
    var reactions: [HomeReaction]? = nil
    var replies: Int? = nil
    var reposts: Int? = nil
    var reposted: Bool? = nil
    var reposted_by: String? = nil
    var quote: HomeQuote? = nil
    var media: [HomeMedia]? = nil
    /// スレッドでの深さ（`/api/home/{id}/thread`）。
    var tree_depth: Int? = nil

    /// タイムラインの行の ID。リポストは元の投稿と別の行になる。
    var entryID: String { entry_id.flatMap { $0.isEmpty ? nil : $0 } ?? id }
    var name: String { display_name.isEmpty ? user_name : display_name }
    var isRemote: Bool { remote ?? false }
    var remoteHost: String? { isRemote ? URL(string: user_id)?.host : nil }
    var date: Date? { ZooDate.parse(created_at) }

    static func isImageID(_ value: String) -> Bool {
        value.count == 64 && value.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
    }

    private enum CodingKeys: String, CodingKey {
        case id, user_id, user_name, display_name, content, created_at, apub, visibility, channel_id, channel_name
        case remote, url, likes, liked, entry_id, parent_id, parent, attachments, emojis, actor_emojis, avatar
        case avatar_url, reactions, replies, reposts, reposted, reposted_by, quote, media, tree_depth
    }

    init(id: String, user_id: String, user_name: String, display_name: String, content: String, created_at: String) {
        self.id = id
        self.user_id = user_id
        self.user_name = user_name
        self.display_name = display_name
        self.content = content
        self.created_at = created_at
    }

    /// 表示用の項目は、1 つの形が違っても行ごと捨てず、その項目だけを省く。
    init(from decoder: any Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        id = try values.decode(String.self, forKey: .id)
        user_id = (try? values.decode(String.self, forKey: .user_id)) ?? ""
        user_name = (try? values.decode(String.self, forKey: .user_name)) ?? ""
        display_name = (try? values.decode(String.self, forKey: .display_name)) ?? ""
        content = (try? values.decode(String.self, forKey: .content)) ?? ""
        created_at = (try? values.decode(String.self, forKey: .created_at)) ?? ""
        apub = try? values.decodeIfPresent(Bool.self, forKey: .apub)
        visibility = try? values.decodeIfPresent(String.self, forKey: .visibility)
        channel_id = try? values.decodeIfPresent(String.self, forKey: .channel_id)
        channel_name = try? values.decodeIfPresent(String.self, forKey: .channel_name)
        remote = try? values.decodeIfPresent(Bool.self, forKey: .remote)
        url = try? values.decodeIfPresent(String.self, forKey: .url)
        likes = try? values.decodeIfPresent(Int.self, forKey: .likes)
        liked = try? values.decodeIfPresent(Bool.self, forKey: .liked)
        entry_id = try? values.decodeIfPresent(String.self, forKey: .entry_id)
        parent_id = try? values.decodeIfPresent(String.self, forKey: .parent_id)
        parent = try? values.decodeIfPresent(HomeParentPost.self, forKey: .parent)
        attachments = try? values.decodeIfPresent([MessageAttachment].self, forKey: .attachments)
        emojis = try? values.decodeIfPresent([HomeEmoji].self, forKey: .emojis)
        actor_emojis = try? values.decodeIfPresent([HomeEmoji].self, forKey: .actor_emojis)
        avatar = try? values.decodeIfPresent(HomeAvatar.self, forKey: .avatar)
        avatar_url = try? values.decodeIfPresent(String.self, forKey: .avatar_url)
        reactions = try? values.decodeIfPresent([HomeReaction].self, forKey: .reactions)
        replies = try? values.decodeIfPresent(Int.self, forKey: .replies)
        reposts = try? values.decodeIfPresent(Int.self, forKey: .reposts)
        reposted = try? values.decodeIfPresent(Bool.self, forKey: .reposted)
        reposted_by = try? values.decodeIfPresent(String.self, forKey: .reposted_by)
        quote = try? values.decodeIfPresent(HomeQuote.self, forKey: .quote)
        media = try? values.decodeIfPresent([HomeMedia].self, forKey: .media)
        tree_depth = try? values.decodeIfPresent(Int.self, forKey: .tree_depth)
    }

    /// アバター。ローカルの投稿者は同期済みの利用者の画像を優先し、連合の投稿者は取り込んだ画像だけを使う（Web と同じ）。
    func avatarURL(server: String, localAvatar: URL?) -> URL? {
        if isRemote {
            return avatar?.proxyURL(server: server)
        }
        if let localAvatar { return localAvatar }
        return DisplayEmoji.assetURL(avatar_url, relativeTo: server)
    }

    /// 連合の投稿者は `@user@host`、ローカルの投稿者は `@user`。
    var account: String {
        guard isRemote else { return "@\(user_name)" }
        let host = URL(string: user_id)?.host
            ?? (user_name.contains("@") ? String(user_name[user_name.index(after: user_name.lastIndex(of: "@")!)...]) : "")
        guard !host.isEmpty else { return "@\(user_name)" }
        let name = user_name.hasSuffix("@\(host)") ? String(user_name.dropLast(host.count + 1)) : user_name
        return "@\(name)@\(host)"
    }

    /// 本文の末尾に受信側が付けた引用元のリンクだけを外す（本文中のリンクは残す。Web と同じ）。
    static func body(_ content: String, quote: HomeQuote?) -> String {
        guard let quote else { return content }
        let reference = "<\(quote.uri)>"
        if content.hasSuffix("\n\nRE: \(reference)") { return String(content.dropLast("\n\nRE: \(reference)".count)) }
        if content == reference { return "" }
        if content.hasSuffix("\n\n\(reference)") { return String(content.dropLast("\n\n\(reference)".count)) }
        return content
    }

    /// 本文の表示に使うメッセージ。チャンネルのメッセージと同じ MFM・リンク・絵文字の表示を使う。
    static func message(id: String, content: String, emojis: [HomeEmoji]?, createdAt: String,
                        channelID: String?, attachments: [MessageAttachment] = []) -> Message {
        var display = MessageDisplayData(reactions: [])
        for emoji in emojis ?? [] {
            guard let path = emoji.path else { continue }
            let name = emoji.name.hasPrefix(":") && emoji.name.hasSuffix(":") && emoji.name.count > 2
                ? String(emoji.name.dropFirst().dropLast()) : emoji.name
            display.emojis[name] = DisplayEmoji(url: path, image_id: emoji.image_id)
        }
        display.attachments = attachments
        return Message(id: "home-\(id)", user_id: "", channel_id: channelID ?? "", content: content,
                       created_at: createdAt, display_data: display)
    }
}

/// タイムラインの窓の更新。Web の `mergeTimelineWindow` と同じ規則で、読み込み済みの履歴は取り直さず、
/// 確認した範囲（先頭と `checkedIDs`）にない行だけを消す。
enum HomeTimelineMerge {
    static func merge(current: [HomePost], head: [HomePost], checkedIDs: [String], checked: [HomePost],
                      atTop: Bool) -> [HomePost] {
        let headIDs = Set(head.map(\.entryID))
        let lastOverlap = current.lastIndex { headIDs.contains($0.entryID) }
        let replaceHead = atTop || lastOverlap != nil
        let history: ArraySlice<HomePost> = if replaceHead {
            lastOverlap.map { current[($0 + 1)...] } ?? []
        } else { current[...] }
        let checkedSet = Set(checkedIDs)
        var updates: [String: HomePost] = [:]
        for entry in head + checked { updates[entry.entryID] = entry }
        var seen: Set<String> = []
        var result: [HomePost] = []
        for entry in (replaceHead ? head : []) + Array(history) {
            let id = entry.entryID
            if seen.contains(id) || (checkedSet.contains(id) && updates[id] == nil) { continue }
            seen.insert(id)
            result.append(updates[id] ?? entry)
        }
        return result
    }

    /// 前回の先頭と重なるまでの新着の件数。履歴に切れ目があっても、先頭に対して数える。
    static func newCount(head: [HomePost], previous: [HomePost]) -> Int {
        let known = Set(previous.map(\.entryID))
        return head.firstIndex { known.contains($0.entryID) } ?? head.count
    }
}

// 既定値を持つ項目は、キーが無いか `null` でも行ごと捨てずに既定値で読む（合成の `Decodable` は既定値を使わない）。
extension HomeMedia {
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        url = try c.decode(String.self, forKey: .url)
        name = try? c.decodeIfPresent(String.self, forKey: .name)
        media_type = (try? c.decodeIfPresent(String.self, forKey: .media_type)) ?? ""
        description = try? c.decodeIfPresent(String.self, forKey: .description)
        image_id = try? c.decodeIfPresent(String.self, forKey: .image_id)
        is_sensitive = try? c.decodeIfPresent(Bool.self, forKey: .is_sensitive)
        width = try? c.decodeIfPresent(Int.self, forKey: .width)
        height = try? c.decodeIfPresent(Int.self, forKey: .height)
    }
}

extension HomeReaction {
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        reaction = try c.decode(String.self, forKey: .reaction)
        wire_reaction = try? c.decodeIfPresent(String.self, forKey: .wire_reaction)
        emoji = try? c.decodeIfPresent(HomeEmoji.self, forKey: .emoji)
        count = (try? c.decodeIfPresent(Int.self, forKey: .count)) ?? 0
        selected = (try? c.decodeIfPresent(Bool.self, forKey: .selected)) ?? false
        can_react = try? c.decodeIfPresent(Bool.self, forKey: .can_react)
    }
}

extension HomeQuotedPost {
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        user_id = try? c.decodeIfPresent(String.self, forKey: .user_id)
        id = try c.decode(String.self, forKey: .id)
        remote = try? c.decodeIfPresent(Bool.self, forKey: .remote)
        content = (try? c.decodeIfPresent(String.self, forKey: .content)) ?? ""
        user_name = (try? c.decodeIfPresent(String.self, forKey: .user_name)) ?? ""
        display_name = (try? c.decodeIfPresent(String.self, forKey: .display_name)) ?? ""
        created_at = (try? c.decodeIfPresent(String.self, forKey: .created_at)) ?? ""
        emojis = try? c.decodeIfPresent([HomeEmoji].self, forKey: .emojis)
        actor_emojis = try? c.decodeIfPresent([HomeEmoji].self, forKey: .actor_emojis)
        avatar = try? c.decodeIfPresent(HomeAvatar.self, forKey: .avatar)
        avatar_url = try? c.decodeIfPresent(String.self, forKey: .avatar_url)
        media = try? c.decodeIfPresent([HomeMedia].self, forKey: .media)
    }
}

extension HomeParentPost {
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        user_id = try? c.decodeIfPresent(String.self, forKey: .user_id)
        id = try c.decode(String.self, forKey: .id)
        user_name = (try? c.decodeIfPresent(String.self, forKey: .user_name)) ?? ""
        display_name = (try? c.decodeIfPresent(String.self, forKey: .display_name)) ?? ""
        content = (try? c.decodeIfPresent(String.self, forKey: .content)) ?? ""
        emojis = try? c.decodeIfPresent([HomeEmoji].self, forKey: .emojis)
        media = try? c.decodeIfPresent([HomeMedia].self, forKey: .media)
        attachments = try? c.decodeIfPresent([MessageAttachment].self, forKey: .attachments)
        quote = try? c.decodeIfPresent(HomeQuote.self, forKey: .quote)
        channel_id = try? c.decodeIfPresent(String.self, forKey: .channel_id)
    }
}

/// 投稿の公開範囲（Web の投稿欄と同じ 3 つ）。
enum HomeVisibility: String, CaseIterable, Identifiable, Sendable {
    /// `local` は選べず、ローカルの投稿への返信だけに使う（Android の `homeReplyOptions` と同じ）。
    case `public`, unlisted, followers, local

    /// 投稿欄で選べる公開範囲。
    static let selectable: [HomeVisibility] = [.public, .unlisted, .followers]

    var id: String { rawValue }

    var title: String {
        switch self {
        case .public: "パブリック"
        case .unlisted: "ホーム"
        case .followers: "フォロワー限定"
        case .local: "ローカル"
        }
    }

    var symbol: String {
        switch self {
        case .public: "globe"
        case .unlisted: "house"
        case .followers: "lock"
        case .local: "building.2"
        }
    }

    /// 返信先に合わせた公開範囲。Web の `replyVisibility` と同じ規則で、返信先より広くしない。
    static func forReply(_ current: HomeVisibility, parent: String?, channelLinked: Bool) -> HomeVisibility {
        // ローカルの投稿への返信は、ローカルの一覧とスレッドで同じ人に見えるよう、ローカルのまま送る。
        if parent == "local" { return .local }
        if channelLinked, current == .followers { return parent == "unlisted" ? .unlisted : .public }
        if parent == "followers" { return .followers }
        return parent == "unlisted" && current == .public ? .unlisted : current
    }

    /// 返信先の公開範囲で選べない値（Web と同じ）。
    func unavailable(replyingTo parent: HomePost?) -> Bool {
        guard let parent else { return false }
        return (parent.channel_id != nil && self == .followers)
            || (parent.visibility == "followers" && self != .followers)
            || (parent.visibility == "unlisted" && self == .public)
    }
}

/// 送信する投稿。
struct HomeDraft: Equatable, Sendable {
    var content: String
    var visibility: HomeVisibility
    var apub: Bool
    var inReplyTo: String?
}

/// ユーザーの検索結果とプロフィール（`/api/activitypub/search`・`/api/activitypub/accounts`）。
struct HomeAccount: Codable, Hashable, Identifiable, Sendable {
    let id: String
    var user_name: String = ""
    var display_name: String = ""
    var summary: String? = nil
    var remote: Bool = false
    var url: String? = nil
    var created_at: String? = nil
    var avatar: HomeAvatar? = nil
    var avatar_url: String? = nil
    /// フォローの状態。`nil` はフォローしていない、`false` は承認待ち、`true` はフォロー中。
    var following: Bool? = nil
    /// 表示名のカスタム絵文字。
    var emojis: [HomeEmoji]? = nil

    var name: String { display_name.isEmpty ? user_name : display_name }
    /// 連合先のアカウントのサーバー。自己紹介のホスト省略のメンションを解決する。
    var remoteHost: String? { remote ? URL(string: id)?.host : nil }

    private enum CodingKeys: String, CodingKey {
        case id, user_name, display_name, summary, remote, url, created_at, avatar, avatar_url, following, emojis
    }

    init(id: String, user_name: String, display_name: String, remote: Bool) {
        self.id = id
        self.user_name = user_name
        self.display_name = display_name
        self.remote = remote
    }

    init(from decoder: any Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        id = try values.decode(String.self, forKey: .id)
        user_name = (try? values.decode(String.self, forKey: .user_name)) ?? ""
        display_name = (try? values.decode(String.self, forKey: .display_name)) ?? ""
        summary = try? values.decodeIfPresent(String.self, forKey: .summary)
        remote = (try? values.decode(Bool.self, forKey: .remote)) ?? false
        url = try? values.decodeIfPresent(String.self, forKey: .url)
        created_at = try? values.decodeIfPresent(String.self, forKey: .created_at)
        avatar = try? values.decodeIfPresent(HomeAvatar.self, forKey: .avatar)
        avatar_url = try? values.decodeIfPresent(String.self, forKey: .avatar_url)
        following = try? values.decodeIfPresent(Bool.self, forKey: .following)
        emojis = try? values.decodeIfPresent([HomeEmoji].self, forKey: .emojis)
    }

    func avatarURL(server: String, localAvatar: URL?) -> URL? {
        if remote { return avatar?.proxyURL(server: server) }
        if let localAvatar { return localAvatar }
        return DisplayEmoji.assetURL(avatar_url, relativeTo: server)
    }

    var account: String {
        var post = HomePost(id: id, user_id: id, user_name: user_name, display_name: display_name, content: "", created_at: "")
        post.remote = remote
        return post.account
    }
}

/// ホームの中の移動先。
enum HomeRoute: Hashable {
    case post(String)
    case user(String)
}

/// `homePath` に積む 1 画面。同じ投稿・投稿者を重ねて開いても、画面ごとに区別する（いちばん上の画面だけが購読・取得する）。
struct HomeDestination: Hashable {
    let id = UUID()
    let route: HomeRoute

    static func post(_ id: String) -> HomeDestination { HomeDestination(route: .post(id)) }
    static func user(_ actor: String) -> HomeDestination { HomeDestination(route: .user(actor)) }
}
