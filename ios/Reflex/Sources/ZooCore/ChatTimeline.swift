import Foundation
import Observation

public protocol ChatRow: Equatable {
    var id: String { get }
    var user_id: String { get }
    var channel_id: String { get }
    var parent_id: String? { get }
    var content: String { get }
    var chatEncryption: ChatRowEncryption { get }
    var date: Date? { get }
    var updatedDate: Date? { get }
    var deleted_at: String? { get }
    func retainingDisplay(from remote: Self?) -> Self
}

@Observable @MainActor
public final class ChatTimeline<Row: ChatRow> {
    public enum Action {
        case snapshot([Row])
        case posted(Row)
        case removed(String)
        case render
        case clear(keepingWrites: Bool)
    }

    enum Mutation {
        case edit(Row, String)
        case delete(Row)
    }

    public private(set) var messages: [Row] = []
    public private(set) var byID: [String: Row] = [:]
    public private(set) var roots: [Row] = []
    public private(set) var replies: [String: [Row]] = [:]
    public private(set) var mutationInProgress = false
    public private(set) var actionError: String?
    public private(set) var lastReadID: String?
    public private(set) var readError: String?
    private let channelID: String
    private let userID: String
    @ObservationIgnored private var localWrites = [String: Row]()
    @ObservationIgnored private var remote = [Row]()
    @ObservationIgnored private var deletedIDs = Set<String>()
    @ObservationIgnored private var generation = UUID()

    public init(channelID: String, userID: String) {
        self.channelID = channelID
        self.userID = userID
    }

    public static func validContent(_ text: String) -> Bool {
        !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && text.unicodeScalars.count <= 40_000
    }

    public func send(action: Action, prepare: (inout [String: Row]) -> Void = { _ in }) {
        switch action {
        case .snapshot(let rows): remote = rows
        case .posted(let message): localWrites[message.id] = message
        case .removed(let id):
            deletedIDs.insert(id)
            localWrites[id] = nil
            index(messages.filter { $0.id != id })
            return
        case .render: break
        case .clear(let keepingWrites):
            remote = []
            if !keepingWrites {
                localWrites = [:]
                deletedIDs = []
                lastReadID = nil
                readError = nil
                actionError = nil
            }
            index([])
            return
        }

        var rows = mergingWrites(into: remote)
        prepare(&rows)
        guard rows != byID else { return }
        let dated = rows.values.map { ($0, $0.date ?? .distantPast) }
        let ordered = dated.sorted { left, right in
            left.1 == right.1 ? left.0.id < right.0.id : left.1 < right.1
        }
        index(ordered.map(\.0))
    }

    private func index(_ rows: [Row]) {
        let indexed = Dictionary(uniqueKeysWithValues: rows.map { ($0.id, $0) })
        var roots: [Row] = []
        var replies: [String: [Row]] = [:]
        for row in rows {
            if let parent = row.parent_id { replies[parent, default: []].append(row) }
            if row.parent_id.flatMap({ indexed[$0] }) == nil { roots.append(row) }
        }
        messages = rows
        byID = indexed
        self.roots = roots
        self.replies = replies
    }

    private func mergingWrites(into snapshot: [Row]) -> [String: Row] {
        var rows = Dictionary(snapshot.filter { $0.channel_id == channelID }.map { ($0.id, $0) }, uniquingKeysWith: { _, new in new })
        for (id, local) in localWrites {
            if let remote = rows[id] {
                let remoteUpdated = remote.updatedDate
                let localUpdated = local.updatedDate
                let created = remote.date
                let acknowledged = remote.content == local.content &&
                    remoteUpdated != nil && remoteUpdated == localUpdated &&
                    created != nil && created == local.date
                if remote.deleted_at != nil || acknowledged || (remoteUpdated ?? .distantPast) > (localUpdated ?? .distantPast) {
                    localWrites[id] = nil
                    continue
                }
            }
            rows[id] = local.retainingDisplay(from: rows[id])
        }
        for id in deletedIDs {
            // 別フィードでの欠落を削除確認にせず、明示的な墓標かストア終了まで保持する。
            if rows[id]?.deleted_at != nil { deletedIDs.remove(id) }
            rows[id] = nil
        }
        return rows.filter { $0.value.deleted_at == nil }
    }

    func invalidate() {
        generation = UUID()
        mutationInProgress = false
    }

    func mutate(_ mutation: Mutation, canPost: Bool, expired: () -> Void,
                       prepare: (inout [String: Row]) -> Void = { _ in },
                       perform: @MainActor () async throws -> Row?) async -> Bool {
        guard canPost, !mutationInProgress else { return false }
        switch mutation {
        case .edit(let row, let text):
            guard row.user_id == userID, Self.validContent(text) else { return false }
        case .delete(let row):
            guard row.user_id == userID else { return false }
        }
        let epoch = generation
        mutationInProgress = true
        defer { if epoch == generation { mutationInProgress = false } }
        do {
            let updated = try await perform()
            guard epoch == generation, !Task.isCancelled else { return false }
            switch mutation {
            case .edit:
                // 暗号化チャネルは、次の購読結果が届くまで表示を変えない。
                if let updated { send(action: .posted(updated), prepare: prepare) }
            case .delete(let row): send(action: .removed(row.id))
            }
            actionError = nil
            return true
        } catch {
            guard generation == epoch, !Task.isCancelled, !(error is CancellationError) else { return false }
            if case ZooError.expiredSession = error { expired() }
            else { actionError = error.localizedDescription }
            return false
        }
    }

    public func markRead(through messageID: String, history: Bool, allowed: () -> Bool,
                         expired: () -> Void, didRead: () -> Void, save: @MainActor () async throws -> Void) async {
        guard !history else { return }
        let epoch = generation
        var delay = 2
        while allowed(), epoch == generation, !Task.isCancelled, lastReadID != messageID {
            do {
                try await save()
                guard generation == epoch, !Task.isCancelled else { return }
                lastReadID = messageID
                readError = nil
                didRead()
                return
            } catch {
                guard generation == epoch, !Task.isCancelled, !(error is CancellationError) else { return }
                if case ZooError.expiredSession = error { expired(); return }
                if case ZooError.rejected(let status, _) = error,
                   (400..<500).contains(status), status != 408, status != 429 {
                    readError = "既読を保存できませんでした。会話を開き直してください。"
                    return
                }
                readError = "既読を保存できませんでした。最新位置で再試行します。"
                do { try await Task.sleep(for: .seconds(delay)) } catch { return }
                delay = min(delay * 2, 30)
            }
        }
    }
}
