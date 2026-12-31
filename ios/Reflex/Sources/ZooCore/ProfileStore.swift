import Foundation
import Observation

public struct PublicProfile: Codable, Equatable, Sendable {
    public var display_name: String
    public let default_display_name: String
    public var summary: String

    public init(display_name: String, default_display_name: String, summary: String) {
        self.display_name = display_name
        self.default_display_name = default_display_name
        self.summary = summary
    }

    public var name: String { display_name.isEmpty ? default_display_name : display_name }

    public var canSave: Bool {
        let name = display_name.trimmingCharacters(in: .whitespacesAndNewlines)
        return name.unicodeScalars.count <= 100 && !name.unicodeScalars.contains { $0.properties.generalCategory == .control }
            && summary.unicodeScalars.count <= 1000 && !summary.contains("\0")
    }
}

@MainActor
public protocol ProfileClient: Sendable {
    func publicProfile() async throws -> PublicProfile
    func updatePublicProfile(name: String, summary: String) async throws -> PublicProfile
}

@MainActor @Observable
public final class ProfileStore {
    public struct State: Encodable, Equatable, Sendable {
        public fileprivate(set) var profile: PublicProfile?
        public fileprivate(set) var draft: PublicProfile?
        public fileprivate(set) var saving = false
        public fileprivate(set) var loadError: String?
        public fileprivate(set) var saveError: String?
        public fileprivate(set) var showingCatalog = false
    }

    public enum Action {
        case edit, cancelEdit, save, load
        case setName(String), setSummary(String)
        case showCatalog(Bool)
    }

    public private(set) var state = State()
    private let client: any ProfileClient
    private let onExpired: () -> Void
    @ObservationIgnored private var loading: Task<Void, Never>?
    @ObservationIgnored private var saving: Task<Void, Never>?
    @ObservationIgnored private var closed = false

    public init(client: any ProfileClient, onExpired: @escaping () -> Void) {
        self.client = client
        self.onExpired = onExpired
    }

    public func load() async {
        guard !Task.isCancelled, let request = send(action: .load) else { return }
        await withTaskCancellationHandler {
            await request.value
        } onCancel: {
            request.cancel()
        }
    }

    @discardableResult
    public func send(action: Action) -> Task<Void, Never>? {
        guard !closed, !state.saving else { return nil }
        switch action {
        case .load:
            loading?.cancel()
            state.loadError = nil
            loading = Task { [weak self, client] in
                do {
                    try Task.checkCancellation()
                    let value = try await client.publicProfile()
                    if !Task.isCancelled { self?.state.profile = value }
                } catch {
                    guard !Task.isCancelled else { return }
                    if case ZooError.expiredSession = error { self?.onExpired() }
                    else { self?.state.loadError = "公開プロフィールを読み込めませんでした。" }
                }
            }
            return loading
        case .showCatalog(let presented): state.showingCatalog = presented
        case .edit:
            guard state.draft == nil else { return nil }
            state.draft = state.profile
            state.saveError = nil
        case .cancelEdit:
            state.draft = nil
            state.saveError = nil
        case .setName(let name): state.draft?.display_name = name
        case .setSummary(let summary): state.draft?.summary = summary
        case .save:
            guard let draft = state.draft, draft.canSave else { return nil }
            // 保存前の読み込みが後から完了しても、保存済みの値を上書きしない。
            loading?.cancel()
            state.saving = true
            state.saveError = nil
            saving = Task { [weak self, client] in
                defer { self?.state.saving = false }
                do {
                    try Task.checkCancellation()
                    let value = try await client.updatePublicProfile(name: draft.display_name, summary: draft.summary)
                    try Task.checkCancellation()
                    self?.state.profile = value
                    self?.state.loadError = nil
                    self?.state.draft = nil
                } catch {
                    guard !Task.isCancelled else { return }
                    if case ZooError.expiredSession = error { self?.onExpired() }
                    else { self?.state.saveError = "保存できませんでした。もう一度お試しください。" }
                }
            }
            return saving
        }
        return nil
    }

    public func shutdown() {
        closed = true
        loading?.cancel()
        saving?.cancel()
        state = State()
    }
}
