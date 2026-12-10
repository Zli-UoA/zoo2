import Foundation

@MainActor
final class SyncSession {
    let cache: SyncCache
    let lease: SyncLease
    private(set) var active = true
    private var revokedChannels: Set<String> = []
    private var uncachedChannels: Set<String> = []
    private var channelVersions: [String: UUID] = [:]
    private var revocationVersion = UUID()
    private var channelRevocation: Task<Void, Error>?
    private struct AttachmentRequest: Hashable, Sendable {
        let channelID: String
        let version: UUID
        let attachmentID: String
        let encrypted: Bool
        let reload: Bool
    }
    private struct AttachmentDownload {
        let task: Task<Data, Error>
        var readers: Set<UUID> = []
    }
    private var attachmentDownloads: [AttachmentRequest: AttachmentDownload] = [:]
    #if DEBUG
    var onAttachmentDownloadJoined: (() -> Void)?
    #endif
    private(set) var knownChannels: [String: Channel] = [:]
    private(set) var knownChannelsRevision = UUID()
    var onChannelRevoked: (@MainActor (String, Channel?) -> Void)?
    var onChannelAuthorized: (@MainActor (String) -> Void)?
    var onChannelEncrypted: (@MainActor (String) -> Void)?

    init(cache: SyncCache, lease: SyncLease) { self.cache = cache; self.lease = lease }

    func check(channelID: String? = nil, channelVersion expected: UUID? = nil) throws {
        try Task.checkCancellation()
        guard active, channelID.map({ !revokedChannels.contains($0) }) ?? true else { throw CancellationError() }
        if let channelID, let expected, channelVersion(channelID) != expected { throw CancellationError() }
    }

    func load<T: Decodable & Sendable>(_ key: String, as type: T.Type) async throws -> T? {
        try check()
        let version = revocationVersion
        // 永続削除前の読み取りと、デコード中の失効を会話単位の値でも遮断する。
        _ = await channelRevocation?.result
        try check()
        try checkRevocationVersion(version)
        let cached = try await cache.loadVersioned(key, lease: lease)
        let data = cached?.payload
        try check()
        do {
            let value = try await data.asyncDecode(type)
            try check()
            try checkRevocationVersion(version)
            return value
        } catch is DecodingError {
            // キャッシュはサーバーから再構築できるため、旧形式の値で同期を止めない。
            if let cached { try await cache.remove(key, matching: cached.revision, lease: lease) }
            return nil
        }
    }

    func channelVersion(_ id: String) -> UUID {
        if let version = channelVersions[id] { return version }
        let version = UUID()
        channelVersions[id] = version
        return version
    }

    func isRevoked(_ id: String) -> Bool { revokedChannels.contains(id) }

    func shareAttachment(_ attachment: MessageAttachment, channelID: String, version: UUID, reload: Bool,
                         fetch: @escaping @MainActor () async throws -> Data) async throws -> Data {
        try check(channelID: channelID, channelVersion: version)
        let key = AttachmentRequest(channelID: channelID, version: version, attachmentID: attachment.id.lowercased(),
                                    encrypted: attachment.encryptedFileID != nil, reload: reload)
        let reader = UUID()
        let ongoing = attachmentDownloads[key]
        var download = ongoing ?? AttachmentDownload(task: Task { try await fetch() })
        download.readers.insert(reader)
        attachmentDownloads[key] = download
        #if DEBUG
        if ongoing != nil { onAttachmentDownloadJoined?() }
        #endif
        defer { releaseAttachment(key, reader: reader) }
        return try await withTaskCancellationHandler {
            let result = await download.task.result
            try check(channelID: channelID, channelVersion: version)
            return try result.get()
        } onCancel: {
            Task { @MainActor [weak self] in self?.releaseAttachment(key, reader: reader) }
        }
    }

    private func releaseAttachment(_ key: AttachmentRequest, reader: UUID) {
        guard var download = attachmentDownloads[key], download.readers.remove(reader) != nil else { return }
        if download.readers.isEmpty {
            attachmentDownloads[key] = nil
            download.task.cancel()
        } else {
            attachmentDownloads[key] = download
        }
    }

    func loadAttachment(_ attachment: MessageAttachment, channelID: String, version: UUID, reload: Bool) async throws -> Data? {
        try check(channelID: channelID, channelVersion: version)
        guard !uncachedChannels.contains(channelID) else { return nil }
        do {
            let data = try await cache.loadAttachment(attachment, channelID: channelID, version: version, reload: reload, lease: lease)
            try check(channelID: channelID, channelVersion: version)
            return uncachedChannels.contains(channelID) ? nil : data
        } catch {
            try check(channelID: channelID, channelVersion: version)
            guard uncachedChannels.contains(channelID) else { throw error }
            return nil
        }
    }

    func storeAttachment(_ data: Data, attachment: MessageAttachment, channelID: String, version: UUID) async throws {
        try check(channelID: channelID, channelVersion: version)
        guard !uncachedChannels.contains(channelID) else { return }
        do {
            try await cache.storeAttachment(data, attachment: attachment, channelID: channelID, version: version, lease: lease)
        } catch {
            try check(channelID: channelID, channelVersion: version)
            guard uncachedChannels.contains(channelID) else { throw error }
        }
        try check(channelID: channelID, channelVersion: version)
    }

    func rememberChannels(_ channels: [Channel]) {
        for channel in channels { knownChannels[channel.id] = channel.deleted_at == nil ? channel : nil }
        knownChannelsRevision = UUID()
    }

    func checkKnownChannelsRevision(_ expected: UUID) throws {
        guard knownChannelsRevision == expected else { throw SyncInvalidation.resources }
    }

    func revocationVersion(for path: String) -> UUID? {
        let key = path.hasPrefix("api/") ? "snapshot:" + path : path
        return SyncCache.revocationResources.contains(key) ? revocationVersion : nil
    }

    func checkRevocationVersion(_ expected: UUID?) throws {
        if let expected, expected != revocationVersion { throw SyncInvalidation.resources }
    }

    func authorizeChannel(_ id: String, version: UUID) async throws {
        try check()
        guard channelVersion(id) == version else { throw CancellationError() }
        guard revokedChannels.contains(id) else { return }
        _ = await channelRevocation?.result
        try check()
        guard channelVersion(id) == version else { throw CancellationError() }
        if !uncachedChannels.contains(id) { try await cache.authorizeChannel(id, version: version, lease: lease) }
        try check()
        guard channelVersion(id) == version else { throw CancellationError() }
        revokedChannels.remove(id)
        onChannelAuthorized?(id)
    }

    /// 書き込んだら true。キャッシュの対象外（暗号化への切替など）で書かなかったら false。
    @discardableResult
    func store<T: Encodable & Sendable>(_ value: T, key: String, channelID: String? = nil,
                                        channelVersion expectedVersion: UUID? = nil, revocationVersion: UUID? = nil) async throws -> Bool {
        try check(channelID: channelID, channelVersion: expectedVersion)
        try checkRevocationVersion(revocationVersion)
        if let channelID, uncachedChannels.contains(channelID) { return false }
        let data = try await encodeSyncValue(value)
        try check(channelID: channelID, channelVersion: expectedVersion)
        try checkRevocationVersion(revocationVersion)
        if let channelID, uncachedChannels.contains(channelID) { return false }
        try await cache.store(data, resource: key, channelID: channelID, channelVersion: expectedVersion,
                              revocationVersion: revocationVersion, lease: lease)
        try check(channelID: channelID, channelVersion: expectedVersion)
        try checkRevocationVersion(revocationVersion)
        return true
    }

    /// 暗号化への切替では平文キャッシュだけを無効にし、閲覧権限と画面の世代は維持する。
    @discardableResult
    func excludeFromCache(_ id: String, version: UUID) async throws -> UUID {
        try check()
        guard channelVersion(id) == version else { throw CancellationError() }
        guard uncachedChannels.insert(id).inserted else { return revocationVersion }
        onChannelEncrypted?(id)
        revocationVersion = UUID()
        let previous = channelRevocation
        let revocationVersion = revocationVersion
        let removal = Task { [cache, lease] in
            _ = await previous?.result
            try await cache.revokeChannel(id, version: version, revocationVersion: revocationVersion, lease: lease)
        }
        channelRevocation = removal
        // 削除失敗時も cache 側の読取・書込禁止を保ち、暗号文の表示は続ける。
        _ = await removal.result
        try check()
        guard channelVersion(id) == version else { throw CancellationError() }
        return revocationVersion
    }

    @discardableResult
    func revokeChannel(_ id: String, retaining channel: Channel? = nil) async throws -> UUID {
        try check()
        revokedChannels.insert(id)
        for key in attachmentDownloads.keys.filter({ $0.channelID == id }) {
            attachmentDownloads.removeValue(forKey: key)?.task.cancel()
        }
        let version = UUID()
        channelVersions[id] = version
        revocationVersion = UUID()
        knownChannels[id] = channel
        onChannelRevoked?(id, channel)
        let previous = channelRevocation
        let revocationVersion = revocationVersion
        let revocation = Task { [cache, lease] in
            _ = await previous?.result
            try await cache.revokeChannel(id, version: version, revocationVersion: revocationVersion, lease: lease)
        }
        channelRevocation = revocation
        do { try await revocation.value }
        catch {
            // キャッシュの削除失敗で403/404や削除済みの会話情報を隠さず、画面でも失効を反映する。
            try check()
            if error is CancellationError || error is SyncInvalidation { throw error }
        }
        return revocationVersion
    }

    @discardableResult
    func storeRecovery<T: Encodable & Sendable>(_ value: T, key: String, channelID: String? = nil,
                                               channelVersion: UUID? = nil, revocationVersion: UUID? = nil) async throws -> Bool {
        do {
            return try await store(value, key: key, channelID: channelID, channelVersion: channelVersion,
                                   revocationVersion: revocationVersion)
        } catch {
            try check(channelID: channelID, channelVersion: channelVersion)
            try checkRevocationVersion(revocationVersion)
            if error is CancellationError || error is SyncInvalidation { throw error }
            return false
        }
    }

    /// 旧形式（`replica=full` で作った同期位置）の記録を、この接続で 1 回だけ消す。新しい形式のキーでは読まない。
    private var removedLegacyKeys: Set<String> = []
    func removeLegacy(_ key: String) async {
        guard !removedLegacyKeys.contains(key) else { return }
        // 記録があるときだけ消す（毎回の保存を避ける）。消せなかったときは、次の保存で再試行する。
        // 読み出しに失敗したときは、記録がないと決めつけず、次の保存で再試行する。
        let existing: Data?
        do { existing = try await cache.load(key, lease: lease) } catch { return }
        guard existing != nil else { removedLegacyKeys.insert(key); return }
        do { try await cache.remove(key, lease: lease); removedLegacyKeys.insert(key) } catch {}
    }

    func close() -> Task<Void, Error> {
        active = false
        for download in attachmentDownloads.values { download.task.cancel() }
        attachmentDownloads.removeAll()
        onChannelRevoked = nil
        onChannelAuthorized = nil
        onChannelEncrypted = nil
        knownChannels = [:]
        return Task { try await cache.revoke(lease) }
    }
}
