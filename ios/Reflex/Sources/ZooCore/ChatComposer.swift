import Foundation
import Observation

public protocol ChatFile: Identifiable where ID == UUID {
    var isSensitive: Bool { get set }
}

/// 添付の実体（端末の一時ファイルや選択結果）はホストに任せ、選択と送信の寿命を会話に合わせる。
@Observable @MainActor
public final class ChatComposer<File: ChatFile> {
    public struct Post {
        public let id: String
        public let content: String
        public let files: [File]
        public let parentID: String?
        public let invalidated: [UUID]
    }

    public enum Action {
        case change(String, parentID: String?)
        case replaceDrafts([String: String])
        case replaceErrors([String: String])
        case remove(UUID, parentID: String?)
        case sensitive(UUID, Bool, parentID: String?)
        case reset(keepText: Bool)
    }

    private struct Pending {
        let id: String
        let text: String
        let ids: [UUID]
        let sensitive: [UUID]
        var attempted = false
    }

    public private(set) var drafts = [String: String]()
    public private(set) var errors = [String: String]()
    public private(set) var files = [String: [File]]()
    public private(set) var sending = Set<String>()
    public private(set) var importing = Set<String>()
    private var pending = [String: Pending]()
    private var generation = UUID()
    private let limit: Int
    private let nextID: () -> String

    public init(limit: Int, nextID: @escaping () -> String = { UUID().uuidString.lowercased() }) {
        self.limit = limit
        self.nextID = nextID
    }

    public static func key(_ parentID: String?) -> String { parentID ?? "root" }

    @discardableResult
    public func send(action: Action) -> Bool {
        switch action {
        case .change(let text, let parent): drafts[Self.key(parent)] = text
        case .replaceDrafts(let values): drafts = values
        case .replaceErrors(let values): errors = values
        case .remove(let id, let parent):
            let key = Self.key(parent)
            guard !sending.contains(key), !importing.contains(key) else { return false }
            files[key]?.removeAll { $0.id == id }
            errors[key] = nil
        case .sensitive(let id, let value, let parent):
            let key = Self.key(parent)
            guard !sending.contains(key), !importing.contains(key),
                  let index = files[key]?.firstIndex(where: { $0.id == id }) else { return false }
            files[key]?[index].isSensitive = value
        case .reset(let keepText):
            generation = UUID()
            files = [:]
            importing = []
            sending = []
            // 本文だけの再送は、アクセス権の再確認を挟んでも同じ ID で重複を防ぐ。
            if keepText {
                pending = pending.filter { $0.value.ids.isEmpty }
            } else {
                pending = [:]
                drafts = [:]
                errors = [:]
            }
        }
        return true
    }

    public func addFiles(count: Int, parentID: String?, canPost: Bool, load: @MainActor () async throws -> [File]) async {
        let key = Self.key(parentID)
        guard canPost, !sending.contains(key), !importing.contains(key), count > 0 else { return }
        let available = limit - (files[key]?.count ?? 0)
        guard count <= available else { errors[key] = "一度に添付できるファイルは\(limit)個までです。"; return }
        let epoch = generation
        importing.insert(key)
        errors[key] = nil
        defer { if generation == epoch { importing.remove(key) } }
        do {
            let loaded = try await load()
            guard epoch == generation, !Task.isCancelled else { return }
            guard loaded.count <= available else { errors[key] = "一度に添付できるファイルは\(limit)個までです。"; return }
            files[key, default: []].append(contentsOf: loaded)
        } catch {
            guard epoch == generation, !Task.isCancelled else { return }
            errors[key] = "ファイルを追加できませんでした。\(error.localizedDescription)"
        }
    }

    public func canSend(parentID: String?, canPost: Bool) -> Bool {
        let key = Self.key(parentID)
        let text = drafts[key] ?? ""
        return canPost && !sending.contains(key) && !importing.contains(key) && text.unicodeScalars.count <= 40_000
            && (!text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || files[key]?.isEmpty == false)
    }

    /// 同じ下書きの再送ではサーバーの重複防止に使う ID を保つ。本文が変わっていたら以前の添付を再利用しない。
    public func submit(parentID: String?, canPost: Bool, describe: (Error) -> String = { $0.localizedDescription },
                       expired: () -> Void, deliver: @MainActor (Post) async throws -> String?) async -> String? {
        guard canSend(parentID: parentID, canPost: canPost) else { return nil }
        let key = Self.key(parentID)
        let text = drafts[key] ?? ""
        let selected = files[key] ?? []
        let ids = selected.map(\.id)
        let sensitive = selected.filter(\.isSensitive).map(\.id)
        let previous = pending[key]
        let matching = previous.flatMap { $0.text == text && $0.ids == ids && $0.sensitive == sensitive ? $0 : nil }
        let invalidated = matching == nil && previous?.attempted == true ? previous?.ids ?? [] : []
        let request = matching ?? Pending(id: nextID(), text: text, ids: ids, sensitive: sensitive)
        let epoch = generation
        pending[key] = request
        sending.insert(key)
        errors[key] = nil
        defer { if generation == epoch { sending.remove(key) } }
        do {
            let post = Post(id: request.id, content: text, files: selected, parentID: parentID, invalidated: invalidated)
            guard let id = try await deliver(post), generation == epoch, !Task.isCancelled else { return nil }
            pending[key] = nil
            if drafts[key] == text { drafts[key] = "" }
            files[key]?.removeAll { ids.contains($0.id) }
            return id
        } catch {
            guard epoch == generation, !Task.isCancelled, !(error is CancellationError) else { return nil }
            if case ZooError.expiredSession = error { expired(); return nil }
            errors[key] = "送信できませんでした。本文と添付を保持しています。\(describe(error))"
            return nil
        }
    }

    public func attempted(_ post: Post) {
        let key = Self.key(post.parentID)
        if pending[key]?.id == post.id { pending[key]?.attempted = true }
    }
}
