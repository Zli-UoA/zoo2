import Foundation
import Observation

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

@Observable @MainActor
final class ForwardedMessages {
    enum State {
        case loading, resolved(ForwardResolution), failed
        var isLoading: Bool { if case .loading = self { true } else { false } }
    }
    @Observable @MainActor fileprivate final class Entry {
        var state: State = .loading
        var readers = 0
        var expires: ContinuousClock.Instant?
    }

    private let resolve: ([String]) async throws -> [String: ForwardResolution]
    private var entries: [String: Entry] = [:]
    @ObservationIgnored private var request: Task<Void, Never>?
    @ObservationIgnored private var changedDuringRequest = Set<String>()
    @ObservationIgnored private var expiry: Task<Void, Never>?
    private var closed = false

    init(resolve: @escaping ([String]) async throws -> [String: ForwardResolution]) {
        self.resolve = resolve
    }

    func state(for id: String) -> State { entries[id]?.state ?? .loading }

    func isResolved(_ id: String) -> Bool {
        if case .resolved = state(for: id) { true } else { false }
    }

    func watch(_ id: String) async {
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

    func retry(_ id: String) {
        entries[id]?.state = .loading
        schedule()
    }

    func messageChanged(_ messageID: String) {
        guard !entries.isEmpty else { return }
        if request != nil { changedDuringRequest.insert(messageID) }
        for (id, entry) in entries {
            guard case .resolved(let result) = entry.state, id == messageID || result.messageID == messageID else { continue }
            entry.state = .loading
            entry.expires = nil
        }
        schedule()
    }

    func invalidate() {
        request?.cancel()
        request = nil
        for entry in entries.values { entry.state = .loading; entry.expires = nil }
        schedule()
    }

    func close() {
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
