import Foundation

/// 管理者が Web の設定で登録するテーマトピック（チャンネルのカテゴリ）。
/// チャンネル名の接頭辞でチャンネルをフォルダにまとめる（Web の `themeTopicFolders`・Android と同じ規則）。
struct ThemeTopic: Codable, Sendable, Hashable {
    let prefix: String
    let name: String
}

/// `GET /api/workspace/theme-topics` の応答。
struct ThemeTopicRegistry: Codable, Sendable {
    let topics: [ThemeTopic]

    /// 空の接頭辞・名前は使わない（サーバーの検証と同じ前提を、保存済みの値にも適用する）。
    var validTopics: [ThemeTopic] { topics.filter { !$0.prefix.isEmpty && !$0.name.isEmpty } }
}

/// チャンネル一覧の 1 項目。テーマトピックに当たらないチャンネルはそのまま、当たるものはフォルダにまとめる。
enum ChannelListEntry: Identifiable, Equatable {
    case channel(Channel)
    case folder(ThemeTopic, [Channel])

    var id: String {
        switch self {
        case .channel(let channel): "channel:\(channel.id)"
        case .folder(let topic, _): "theme-topic:\(topic.prefix)"
        }
    }
}

/// 一覧の並びを保ったまま、最も長く一致する接頭辞のテーマトピックへチャンネルを振り分ける。
/// フォルダは、その最初のチャンネルの位置に出す。照合は Web（JavaScript の `startsWith`）と同じく UTF-16 単位で行う。
func themeTopicFolders(_ channels: [Channel], topics: [ThemeTopic]) -> [ChannelListEntry] {
    let longestFirst = topics.filter { !$0.prefix.isEmpty }.sorted { $0.prefix.utf16.count > $1.prefix.utf16.count }
    guard !longestFirst.isEmpty else { return channels.map(ChannelListEntry.channel) }
    var entries: [ChannelListEntry?] = []
    var folders: [String: (index: Int, topic: ThemeTopic, channels: [Channel])] = [:]
    for channel in channels {
        let name = channel.channel_name.utf16
        guard let topic = longestFirst.first(where: { name.starts(with: $0.prefix.utf16) }) else {
            entries.append(.channel(channel))
            continue
        }
        if folders[topic.prefix] == nil {
            folders[topic.prefix] = (entries.count, topic, [])
            entries.append(nil)
        }
        folders[topic.prefix]?.channels.append(channel)
    }
    for folder in folders.values { entries[folder.index] = .folder(folder.topic, folder.channels) }
    return entries.compactMap { $0 }
}
