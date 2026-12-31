import Foundation
import Observation

public protocol ChatReactionRow {
    var id: String { get }
    var message_id: String { get }
    var user_id: String { get }
    var emoji: String { get }
    var created_at: String? { get }
}

public struct ReactionGroup: Identifiable, Encodable, Equatable, Sendable {
    public let emoji: String
    public let count: Int
    public let isMine: Bool
    public var id: String { emoji }

    public init(emoji: String, count: Int, isMine: Bool) {
        self.emoji = emoji
        self.count = count
        self.isMine = isMine
    }
}

@Observable @MainActor
public final class ChatReactions<Row: ChatReactionRow> {
    private let userID: String
    private let contains: (String) -> Bool
    private let embeddedRows: (String) -> [Row]?
    private var accessGeneration = UUID()
    @ObservationIgnored public var canonicalEmoji: (String) -> String
    public private(set) var fallbackReactions: [String: [Row]]?
    private var pendingReactions: Set<ReactionTarget> = []
    public private(set) var reactionWrites: [String: [String: ReactionWrite]] = [:]
    private var latestReactionWrite = UUID()
    private var reactionErrors: [String: String] = [:]

    public init(userID: String, contains: @escaping (String) -> Bool, embedded: @escaping (String) -> [Row]?,
                canonical: @escaping (String) -> String = { $0 }) {
        self.userID = userID
        self.contains = contains
        embeddedRows = embedded
        canonicalEmoji = canonical
    }

    public func receive(_ snapshot: [Row]?) {
        fallbackReactions = snapshot.map { Dictionary(grouping: $0, by: \.message_id) }
        reconcileReactionWrites()
    }

    public func reset() {
        accessGeneration = UUID()
        fallbackReactions = nil
        pendingReactions = []
        reactionWrites = [:]
        reactionErrors = [:]
    }

    private struct ReactionTarget: Hashable {
        let messageID: String
        let emoji: String
    }

    public struct ReactionWrite {
        let row: Row
        let isRemoval: Bool
        let token = UUID()
        let receivedAt = Date()
        var sawRemoteRow = false
    }

    public var reactionResyncTicket: UUID? { reactionWrites.isEmpty ? nil : latestReactionWrite }

    public func canReact(to messageID: String, canPost: Bool) -> Bool {
        canPost && contains(messageID) && syncedReactions(for: messageID) != nil
    }

    public func reactionError(for messageID: String) -> String? { reactionErrors[messageID] }

    private func syncedReactions(for messageID: String) -> [Row]? {
        if let rows = embeddedRows(messageID) { return rows }
        return fallbackReactions.map { $0[messageID] ?? [] }
    }

    private func visibleReactions(for messageID: String) -> [Row] {
        guard contains(messageID) else { return [] }
        let rows = (syncedReactions(for: messageID) ?? []).filter { $0.message_id == messageID }
        guard let writes = reactionWrites[messageID] else { return rows }
        return rows.filter { writes[$0.id] == nil } + writes.values.compactMap { $0.isRemoval ? nil : $0.row }
    }

    public func reactionUserIDs(messageID: String, emoji: String) -> [String] {
        Set(visibleReactions(for: messageID).filter { canonicalEmoji($0.emoji) == canonicalEmoji(emoji) }.map(\.user_id)).sorted()
    }

    private func orderedReactions(for messageID: String) -> [Row] {
        let rows = visibleReactions(for: messageID)
        let writes = reactionWrites[messageID]
        let embedded = embeddedRows(messageID) != nil
        // 同梱の配列は追加順。旧形式の購読や同期前の操作は辞書を経由するため、時刻から順序を復元する。
        guard rows.count > 1, !embedded || writes != nil else { return rows }
        return rows.map { row in
            let date = row.created_at.flatMap(ZooDate.parse) ?? writes?[row.id]?.receivedAt
            let tieBreaker = embedded && date == nil ? "" : row.id
            return (row: row, key: (date ?? .distantPast, tieBreaker))
        }.sorted { $0.key < $1.key }.map(\.row)
    }

    public func reactions(for messageID: String) -> [ReactionGroup] {
        var order: [String] = []
        var usersByEmoji: [String: Set<String>] = [:]
        for row in orderedReactions(for: messageID) {
            let emoji = canonicalEmoji(row.emoji)
            if usersByEmoji[emoji] == nil { order.append(emoji) }
            usersByEmoji[emoji, default: []].insert(row.user_id)
        }
        return order.map { emoji in
            let users = usersByEmoji[emoji, default: []]
            return ReactionGroup(emoji: emoji, count: users.count, isMine: users.contains(userID))
        }
    }

    public func isReactionPending(messageID: String, emoji: String) -> Bool {
        pendingReactions.contains { $0.messageID == messageID && canonicalEmoji($0.emoji) == canonicalEmoji(emoji) }
    }

    public func toggleReaction(messageID: String, emoji: String, canPost: Bool,
                               add: @MainActor (String) async throws -> Row,
                               remove: @MainActor (String) async throws -> Void,
                               expired: () -> Void, added: (String) -> Void) async {
        guard canReact(to: messageID, canPost: canPost), !emoji.isEmpty,
              !isReactionPending(messageID: messageID, emoji: emoji) else { return }
        let matching = visibleReactions(for: messageID).filter { canonicalEmoji($0.emoji) == canonicalEmoji(emoji) }
        let own = matching.first { $0.user_id == userID }
        guard own != nil || !emoji.hasPrefix("apub:") else { return }
        let epoch = accessGeneration
        let target = ReactionTarget(messageID: messageID, emoji: emoji)
        pendingReactions.insert(target)
        reactionErrors[messageID] = nil
        defer { if accessGeneration == epoch { pendingReactions.remove(target) } }
        do {
            let write: ReactionWrite
            if let own {
                let seen = syncedReactions(for: messageID)?.contains { $0.id == own.id } == true
                try await remove(own.emoji)
                write = ReactionWrite(row: own, isRemoval: true, sawRemoteRow: seen)
            } else {
                let row = try await add(matching.first?.emoji ?? emoji)
                guard row.message_id == messageID, row.user_id == userID else { throw ZooError.invalidResponse }
                write = ReactionWrite(row: row, isRemoval: false)
            }
            try Task.checkCancellation()
            guard accessGeneration == epoch, contains(messageID) else { return }
            reactionWrites[messageID, default: [:]][write.row.id] = write
            latestReactionWrite = write.token
            reconcileReactionWrites()
            if !write.isRemoval { added(canonicalEmoji(write.row.emoji)) }
        } catch {
            guard accessGeneration == epoch, !Task.isCancelled, !(error is CancellationError) else { return }
            if case ZooError.expiredSession = error { expired() }
            else { reactionErrors[messageID] = "スタンプを変更できませんでした。もう一度お試しください。" }
        }
    }

    public func reconcileReactionWrites() {
        for (messageID, writes) in reactionWrites {
            guard contains(messageID) else { reactionWrites[messageID] = nil; continue }
            guard let synced = syncedReactions(for: messageID) else { continue }
            let confirmedIDs = Set(synced.map(\.id))
            var pending = writes
            for (id, write) in writes {
                if confirmedIDs.contains(id) {
                    if write.isRemoval { pending[id]?.sawRemoteRow = true }
                    else { pending[id] = nil }
                } else if write.isRemoval && write.sawRemoteRow {
                    pending[id] = nil
                }
            }
            reactionWrites[messageID] = pending.isEmpty ? nil : pending
        }
    }

    // 他端末による直後の解除などで、中間状態が同期に現れない場合は、新しい購読の初期取得で照合する。
    public func acceptFreshSnapshot(_ initial: inout [String: [String: ReactionWrite]], isFallback: Bool) {
        for (messageID, writes) in initial {
            guard contains(messageID), (embeddedRows(messageID) == nil) == isFallback,
                  var pending = reactionWrites[messageID] else { continue }
            for (id, write) in writes where pending[id]?.token == write.token { pending[id] = nil }
            reactionWrites[messageID] = pending.isEmpty ? nil : pending
        }
        initial.removeAll()
    }
}

@Observable @MainActor
public final class ChatRecentEmoji {
    public static let limit = 16
    public private(set) var values: [String]

    public init(_ values: [String]) { self.values = Self.unique(values) }

    public func record(_ emoji: String) { values = Self.unique([emoji] + values) }

    public func choices(fallback: [String], canonical: (String) -> String) -> [String] {
        Array(Self.unique((values + fallback).map(canonical)).prefix(6))
    }

    private static func unique(_ values: [String]) -> [String] {
        var seen: Set<String> = []
        return Array(values.filter { !$0.isEmpty && $0.utf8.count <= 256 && !$0.hasPrefix("apub:") && seen.insert($0).inserted }
            .prefix(limit))
    }
}
