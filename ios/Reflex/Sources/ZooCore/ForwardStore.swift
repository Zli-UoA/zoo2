import Foundation
import Observation

public protocol ForwardResult: Sendable {
    var messageID: String? { get }
    var lifetime: Duration { get }
}

@Observable @MainActor
public final class ForwardStore<Resolution: ForwardResult> {
    public enum State {
        case loading, resolved(Resolution), failed
        public var isLoading: Bool { if case .loading = self { true } else { false } }
    }
    @Observable @MainActor fileprivate final class Entry {
        var state: State = .loading
        var readers = 0
        var expires: ContinuousClock.Instant?
    }

    private let resolve: ([String]) async throws -> [String: Resolution]
    private var entries: [String: Entry] = [:]
    @ObservationIgnored private var request: Task<Void, Never>?
    @ObservationIgnored private var changedDuringRequest = Set<String>()
    @ObservationIgnored private var expiry: Task<Void, Never>?
    private var closed = false

    public init(resolve: @escaping ([String]) async throws -> [String: Resolution]) {
        self.resolve = resolve
    }

    public func state(for id: String) -> State { entries[id]?.state ?? .loading }

    public func isResolved(_ id: String) -> Bool {
        if case .resolved = state(for: id) { true } else { false }
    }

    public func watch(_ id: String) async {
        guard !closed, !Task.isCancelled else { return }
        let entry = entries[id] ?? Entry()
        entries[id] = entry
        entry.readers += 1
        schedule()
        defer {
            entry.readers -= 1
            if entry.readers == 0 { entries[id] = nil; schedule() }
        }
        let idle = AsyncStream<Void> { _ in }
        for await _ in idle {}
    }

    public func retry(_ id: String) {
        entries[id]?.state = .loading
        schedule()
    }

    public func messageChanged(_ messageID: String) {
        guard !entries.isEmpty else { return }
        if request != nil { changedDuringRequest.insert(messageID) }
        for (id, entry) in entries {
            guard case .resolved(let result) = entry.state, id == messageID || result.messageID == messageID else { continue }
            entry.state = .loading
            entry.expires = nil
        }
        schedule()
    }

    public func invalidate() {
        request?.cancel()
        request = nil
        for entry in entries.values { entry.state = .loading; entry.expires = nil }
        schedule()
    }

    public func close() {
        closed = true
        entries.removeAll()
        invalidate()
    }

    private func schedule() {
        expiry?.cancel()
        expiry = nil
        guard !entries.isEmpty else { request?.cancel(); request = nil; return }
        for entry in entries.values {
            if let deadline = entry.expires, deadline <= .now {
                entry.state = .loading
                entry.expires = nil
            }
        }
        if let deadline = entries.values.compactMap(\.expires).min() {
            expiry = Task {
                do { try await Task.sleep(until: deadline, clock: .continuous) } catch { return }
                schedule()
            }
        }
        guard request == nil, entries.values.contains(where: { $0.state.isLoading }) else { return }
        request = Task {
            do { try await Task.sleep(for: .milliseconds(20)) } catch { return }
            let batch = entries.filter { $0.value.state.isLoading }.prefix(100)
            changedDuringRequest.removeAll()
            do {
                let results = try await resolve(batch.map(\.key))
                guard !Task.isCancelled else { return }
                for (id, entry) in batch {
                    if let result = results[id] {
                        // 応答を待つ間の編集・削除は次の一括取得で反映する。旧形式のIDは応答のIDとも照合する。
                        if changedDuringRequest.contains(id) || result.messageID.map(changedDuringRequest.contains) == true { continue }
                        entry.state = .resolved(result)
                        entry.expires = .now.advanced(by: result.lifetime)
                    } else { entry.state = .failed }
                }
            } catch {
                guard !Task.isCancelled else { return }
                for (_, entry) in batch { entry.state = .failed }
            }
            request = nil
            schedule()
        }
    }
}
