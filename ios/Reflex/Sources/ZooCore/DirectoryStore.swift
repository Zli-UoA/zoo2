import Foundation
import Observation

@MainActor
public protocol DirectoryHost: AnyObject {
    var user: Person { get }
    var core: WorkspaceCore { get }
    var inbox: InboxStore { get }
    var threads: ChannelThreads { get }
    func name(for channel: Channel) -> String
    func resolveMember(id: String) async throws -> Person
    func channelBlocked(_ id: String) -> Bool
    func applyingDowngradeCheck(_ channel: Channel) -> Channel
    func updateConversation(_ channel: Channel)
    func discardConversation(_ id: String)
    func setCallAccess(_ id: String, allowed: Bool)
    func refreshAfterLeaving() async
    func directoryDidChange()
    func report(_ error: any Error)
}

/// 一覧取得・個別操作・会話からの既読を同じ世代で照合する。通信と他の画面への反映はホストに委ねる。
@MainActor @Observable
public final class DirectoryStore {
    private let client: any DirectoryClient
    private let invalidateForwards: (@MainActor () -> Void)?
    @ObservationIgnored private weak var host: (any DirectoryHost)?
    private var active = true
    public private(set) var channels: [Channel] = []
    public private(set) var unread: Set<String> = []
    public private(set) var markingReadChannelIDs: Set<String> = []
    public private(set) var readUpdateError: String?
    public private(set) var joinedChannelIDs: Set<String> = []
    public private(set) var pinnedChannelIDs: [String] = []
    public private(set) var pinsError: String?
    public private(set) var updatingPin = false
    public private(set) var pinUpdateError: String?
    private var pinsVersion: Int64?
    /// サーバーで確定したピンの並び。`pinnedChannelIDs` は、これに応答待ちの操作（`pendingPin`）を重ねたもの。
    @ObservationIgnored private var confirmedPinIDs: [String] = []
    /// 応答待ちのピン留め・解除。応答を待たずに一覧へ反映し、応答（成功・失敗とも）で外す。
    @ObservationIgnored private var pendingPin: (id: String, pinned: Bool)?
    private var hasLoadedPins = false
    public private(set) var channelMembers: [String: [Person]] = [:]
    public private(set) var memberErrors: [String: String] = [:]
    private var memberRequests: [String: Task<Void, Never>] = [:]
    private var memberRevisions: [String: UUID] = [:]
    public private(set) var updatingChannels: Set<String> = []
    private var channelWrites: [String: Channel] = [:]
    public private(set) var channelGeneration = UUID()
    private var revocationGeneration = UUID()
    public private(set) var channelRevocationGenerations: [String: UUID] = [:]
    @ObservationIgnored public private(set) var readStateRevision = UUID()
    @ObservationIgnored private var readListRevision = UUID()
    @ObservationIgnored private var archivedIDsAtLastReadList: Set<String> = []
    @ObservationIgnored private var channelReadRevisions: [String: UUID] = [:]

    /// 全ユーザー。DM 作成など全員が必要な画面が `loadDirectory()` で遅延取得する。
    public private(set) var directory: [String: Person]?
    private var directoryTask: Task<Void, Never>?
    /// 全件名簿の取得に失敗した（共有ユーザーだけを表示している）。画面から再取得できる。
    public private(set) var directoryFailed = false
    private var sessionToken = UUID()
    /// 取得の開始順。共有ユーザーと全件名簿のどちらが新しいかは、応答の到着順ではなくこの開始順で決める。
    private var fetchClock = 0
    private var peopleAppliedStamp = 0
    private var directoryStamp = 0
    public private(set) var peopleDirectoryLoading = false
    /// 直近の全件名簿の取得が、サーバーから最新を確認できたか（保存済みの復元や失敗では偽）。
    public private(set) var directoryLastFresh = false
    /// 直近の共有ユーザーの応答で実際に受け取った行（過去に個別取得した作者は含まない）。
    private var lastSharedPeople: [Person] = []

    public init(client: any DirectoryClient, host: any DirectoryHost, invalidateForwards: (@MainActor () -> Void)? = nil) {
        self.client = client
        self.host = host
        self.invalidateForwards = invalidateForwards
    }

    public var pinsReady: Bool { hasLoadedPins || pinsError != nil }

    public enum Action {
        case loadPins
        case loadDirectory
        case setPinned(Channel, Bool)
        case markRead(Channel)
        case loadMembers(String)
    }

    public func send(action: Action) async {
        switch action {
        case .loadPins: await loadPins()
        case .loadDirectory: await loadDirectory()
        case .setPinned(let channel, let pinned): await setChannelPinned(channel, pinned: pinned)
        case .markRead(let channel): await markChannelRead(channel)
        case .loadMembers(let id): await loadMembers(channelID: id)
        }
    }

    public enum ChannelAction {
        case changed(Channel, listed: Bool = true)
        case revoke(String, retaining: Channel? = nil)
    }

    /// 権限を失った直後の操作で古い会話や検索結果に触れないよう、画面をまたぐ更新は同じターンで終える。
    public func send(action: ChannelAction) {
        guard active, let host else { return }
        switch action {
        case .changed(let channel, let listed):
            host.updateConversation(channel)
            if channel.encrypted == true, !channel.encryptionIsLocalOverride {
                host.core.search.excludeEncryptedChannel(channel.id)
            }
            if listed || !channel.canCall { host.setCallAccess(channel.id, allowed: channel.canCall) }
        case .revoke(let id, let retained):
            revokeChannel(id, retaining: retained)
            invalidateForwards?()
            host.discardConversation(id)
            host.core.navigation.revokeChannel(id)
            host.inbox.revokeChannel(id)
            host.threads.revokeChannel(id)
            host.core.search.revokeChannel(id)
            host.setCallAccess(id, allowed: retained?.canCall == true)
        }
    }

    public enum Creation {
        case channel(id: String, name: String, description: String, isPrivate: Bool, encrypted: Bool)
        case directMessage(userIDs: [String], encrypted: Bool)
    }

    public func send(creation: Creation) async throws -> Channel {
        guard active else { throw CancellationError() }
        let channel: Channel
        switch creation {
        case let .channel(id, name, description, isPrivate, encrypted):
            let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else { throw ZooError.auth("チャンネル名を入力してください。") }
            channel = try await client.createChannel(id: id, name: trimmed, description: description,
                                                     isPrivate: isPrivate, encrypted: isPrivate && encrypted)
        case let .directMessage(ids, encrypted):
            guard let host, (1...9).contains(ids.count), Set(ids).count == ids.count,
                  !ids.contains(host.user.id) || ids.count == 1 else { throw ZooError.auth("宛先を選び直してください。") }
            channel = try await client.directMessage(userIDs: ids.sorted(), encrypted: encrypted)
        }
        try Task.checkCancellation()
        guard active else { throw CancellationError() }
        return channel
    }

    public enum Mutation {
        case update(Channel, name: String, description: String)
        case archive(Channel)
        case unarchive(Channel)
        case join(Channel)
        case leave(Channel)
        case changeMember(Channel, person: Person, adding: Bool)
    }

    public func send(mutation: Mutation) async throws {
        guard active else { throw CancellationError() }
        switch mutation {
        case .update(let channel, let name, let description):
            try await updateChannel(channel, name: name, description: description)
        case .archive(let channel): try await archiveChannel(channel)
        case .unarchive(let channel): try await unarchiveChannel(channel)
        case .join(let channel): try await joinChannel(channel)
        case .leave(let channel): try await leaveChannel(channel)
        case .changeMember(let channel, let person, let adding):
            try await changeChannelMember(channel, person: person, adding: adding)
        }
    }

    public func receive(_ list: [Channel], states: [ChannelReadState], removedIDs: Set<String> = [], cached: Bool = false) {
        guard active else { return }
        for id in removedIDs { channelRevocationGenerations[id] = UUID() }
        channels = list.sorted { $0.channel_name.localizedStandardCompare($1.channel_name) == .orderedAscending }
        let visibleIDs = Set(channels.map(\.id))
        channelWrites = channelWrites.filter { visibleIDs.contains($0.key) }
        unread = Set(states.filter(\.has_unread).map(\.channel_id))
        readStateRevision = UUID()
        applyListedMemberships(states)
        // 保存した一覧からの表示だけでは、失効した通話の権限を復元しない。
        guard !cached else { return }
        for channel in channels { send(action: .changed(channel)) }
    }

    public func resumableChannel(in navigation: WorkspaceNavigation) -> Channel? {
        guard active, navigation.state.selectedTab == .channels, navigation.state.channelPath.isEmpty,
              let id = navigation.state.lastChannelID, let host, !host.channelBlocked(id) else { return nil }
        return channels.first { $0.id == id && !$0.is_dm && $0.deleted_at == nil && $0.archive_at == nil }
    }

    public func refreshEncryptionPolicy() {
        guard active, let host else { return }
        channels = channels.map { host.applyingDowngradeCheck($0) }
    }

    public func didRead(_ id: String) {
        guard active else { return }
        unread.remove(id)
        readStateRevision = UUID()
        channelReadRevisions[id] = UUID()
    }

    public func beginPeopleFetch() -> Int {
        fetchClock += 1
        return fetchClock
    }

    public func receiveSharedPeople(_ people: [Person], fresh: Bool, stamp: Int) {
        guard active else { return }
        // 全件名簿は、取得できた時点の内容を優先し、その後に届いた共有ユーザーの更新だけを重ねる。
        // 全件名簿より後に始めた取得の結果だけを重ねる（先に始めた古い応答で、新しい名簿を戻さない）。
        // オフラインで復元した保存済みの共有ユーザーは、サーバーで確認していないため全件名簿へ重ねない。
        if fresh, stamp >= peopleAppliedStamp { lastSharedPeople = people }
        if fresh { peopleAppliedStamp = max(peopleAppliedStamp, stamp) }
        if fresh, directory != nil, stamp > directoryStamp { for person in people { directory?[person.id] = person } }
    }

    private func loadDirectory() async {
        guard active else { return }
        if let directoryTask { await directoryTask.value; return }
        // チャンネルの増減では破棄せず、サインアウト・アカウント切替（sessionToken の更新）でだけ破棄する。
        let token = sessionToken
        fetchClock += 1
        let stamp = fetchClock
        peopleDirectoryLoading = true
        directoryLastFresh = false
        let task = Task { [weak self] in
            guard let self else { return }
            defer { if sessionToken == token { peopleDirectoryLoading = false } }
            let all: [Person], fresh: Bool
            do { (all, fresh) = try await client.directorySnapshot() }
            catch {
                guard active, sessionToken == token else { return }
                if case ZooError.expiredSession = error { host?.report(error) }
                directoryFailed = true
                directoryLastFresh = false
                return
            }
            guard active, sessionToken == token else { return }
            // 保存済みの名簿を復元しただけのときは、古い一覧の案内と再読み込みを出す。
            directoryFailed = !fresh
            var next = Dictionary(all.map { ($0.id, $0) }, uniquingKeysWith: { _, new in new })
            directoryLastFresh = fresh
            if !fresh {
                // オフラインで保存済みの名簿を復元したときは、保持中の名簿を維持する（共有ユーザーの更新は applyPeople が重ねている）。
                // 名簿がまだないときだけ、このセッションで受け取った共有ユーザーの行を重ねる。
                if let directory { next = directory }
                else { for person in lastSharedPeople { next[person.id] = person } }
            } else if peopleAppliedStamp > stamp {
                // この取得より後に始めた共有ユーザーの結果が先に届いていたときは、その応答の行だけを保つ。
                for person in lastSharedPeople { next[person.id] = person }
            }
            if fresh { directoryStamp = stamp }
            guard next != directory else { return }
            directory = next
            host?.directoryDidChange()
        }
        directoryTask = task
        await task.value
        if directoryTask == task { directoryTask = nil }
    }

    public func runPins(initialLoadTimeout: Duration = .seconds(10)) async {
        let initialLoadDeadline = Task {
            guard active, !hasLoadedPins else { return }
            do { try await Task.sleep(for: initialLoadTimeout) } catch { return }
            guard active, !Task.isCancelled, !hasLoadedPins, pinsError == nil else { return }
            // 初回の同期が遅くても、取得済みの通常一覧を操作できるようにする。
            pinsError = "ピン留めの取得に時間がかかっています。"
        }
        defer { initialLoadDeadline.cancel() }
        var delay = 2
        while active, !Task.isCancelled {
            let changes = AsyncThrowingStream<Void, Error>.makeStream(bufferingPolicy: .bufferingNewest(1))
            let subscription = Task {
                do {
                    try await client.observeChannelPinChanges { changes.continuation.yield(()) }
                    changes.continuation.finish(throwing: ZooError.invalidResponse)
                } catch { changes.continuation.finish(throwing: error) }
            }
            do {
                defer { subscription.cancel() }
                for try await _ in changes.stream {
                    try Task.checkCancellation()
                    guard active else { return }
                    try await fetchPins()
                    delay = 2
                }
                return
            } catch {
                guard active, !Task.isCancelled else { return }
                if case ZooError.expiredSession = error { host?.report(error); return }
                // 接続できない間は保存済みの一覧を使い、購読の再接続時に版も確認する。
                await loadPins()
                guard active, !Task.isCancelled else { return }
                pinsError = "ピン留めの更新を取得できません。接続を確認して再試行しています。"
                do { try await Task.sleep(for: .seconds(delay)) } catch { return }
                delay = min(delay * 2, 30)
            }
        }
    }

    private func markChannelRead(_ channel: Channel) async {
        guard active, !Task.isCancelled, !channel.is_dm,
              channel.deleted_at == nil, unread.contains(channel.id),
              markingReadChannelIDs.insert(channel.id).inserted else { return }
        readUpdateError = nil
        defer { markingReadChannelIDs.remove(channel.id) }
        do {
            var readRevision = (readListRevision, channelReadRevisions[channel.id])
            var state = try await client.markChannelRead(channelID: channel.id)
            try Task.checkCancellation()
            guard active else { return }
            // 待機中に一覧が新着を反映した可能性があるため、遅れた保存応答だけでは未読を消さない。
            while readRevision != (readListRevision, channelReadRevisions[channel.id]) {
                readRevision = (readListRevision, channelReadRevisions[channel.id])
                state = try await client.readState(channelID: channel.id, allowCached: false, boundary: false)
                try Task.checkCancellation()
                guard active else { return }
            }
            if state.has_unread { unread.insert(channel.id) }
            else { unread.remove(channel.id) }
            readStateRevision = UUID()
            channelReadRevisions[channel.id] = UUID()
        } catch {
            guard active, !Task.isCancelled, !(error is CancellationError) else { return }
            if case ZooError.expiredSession = error { host?.report(error) }
            else { readUpdateError = "「\(host?.name(for: channel) ?? channel.channel_name)」を既読にできませんでした。もう一度お試しください。" }
        }
    }

    private func loadPins() async {
        guard active else { return }
        let epoch = revocationGeneration
        do {
            try await fetchPins(allowOfflineFallback: true)
        } catch {
            guard active, revocationGeneration == epoch, !Task.isCancelled else { return }
            if case ZooError.expiredSession = error { host?.report(error) }
            else { pinsError = "ピン留めを取得できませんでした。" }
        }
    }

    private func fetchPins(allowOfflineFallback: Bool = false) async throws {
        let epoch = revocationGeneration
        let result = try await client.channelPins(allowOfflineFallback: allowOfflineFallback)
        try Task.checkCancellation()
        guard active, revocationGeneration == epoch else { throw CancellationError() }
        applyPins(result)
    }

    public func applyPins(_ result: ChannelPins) {
        guard active else { return }
        // 更新前に始まった一覧取得で、保存済みの状態を巻き戻さない。
        guard result.version >= (pinsVersion ?? 0) else { return }
        pinsVersion = result.version
        hasLoadedPins = true
        confirmedPinIDs = result.pins.sorted {
            $0.position == $1.position ? $0.channel_id < $1.channel_id : $0.position < $1.position
        }.map(\.channel_id)
        showPins()
        pinsError = nil
    }

    /// 確定した並びに応答待ちの操作を重ねて表示する。ピン留めはサーバーと同じく末尾に足し、解除はすぐ外す。
    private func showPins() {
        var ids = confirmedPinIDs
        if let pending = pendingPin {
            if !pending.pinned { ids.removeAll { $0 == pending.id } }
            else if !ids.contains(pending.id) { ids.append(pending.id) }
        }
        pinnedChannelIDs = ids
    }

    private func setChannelPinned(_ channel: Channel, pinned: Bool) async {
        guard active, !updatingPin, channel.deleted_at == nil, !pinned || channel.archive_at == nil else { return }
        updatingPin = true
        pinUpdateError = nil
        let epoch = revocationGeneration
        // 応答を待たずに一覧へ反映する。失敗したら確定した並びに戻る。
        pendingPin = (channel.id, pinned)
        showPins()
        defer {
            updatingPin = false
            if pendingPin?.id == channel.id {
                pendingPin = nil
                showPins()
            }
        }
        do {
            if pinsVersion == nil {
                let latest = try await client.channelPins(allowOfflineFallback: false)
                try Task.checkCancellation()
                guard active, revocationGeneration == epoch else { return }
                applyPins(latest)
            }
            for attempt in 0..<2 {
                try Task.checkCancellation()
                guard active, revocationGeneration == epoch, let version = pinsVersion else { return }
                do {
                    let result = try await client.setChannelPinned(id: channel.id, pinned: pinned, expectedVersion: version)
                    try Task.checkCancellation()
                    guard active, revocationGeneration == epoch else { return }
                    applyPins(result)
                    return
                } catch ZooError.rejected(409, _) where attempt == 0 {
                    let latest = try await client.channelPins(allowOfflineFallback: false)
                    try Task.checkCancellation()
                    guard active, revocationGeneration == epoch else { return }
                    applyPins(latest)
                }
            }
        } catch {
            guard active, revocationGeneration == epoch, !Task.isCancelled, !(error is CancellationError) else { return }
            switch error {
            case ZooError.expiredSession: host?.report(error)
            case ZooError.rejected(409, _): pinUpdateError = "別の端末でピン留めが変更されました。もう一度お試しください。"
            case ZooError.rejected(404, _): pinUpdateError = "このチャンネルは表示できなくなりました。"
            case ZooError.rejected(400, _): pinUpdateError = "ピン留めできませんでした。上限は50件で、アーカイブ済みのチャンネルは追加できません。"
            default: pinUpdateError = "ピン留めを変更できませんでした。接続を確認して、もう一度お試しください。"
            }
        }
    }

    public func reconcile(_ incoming: Channel, confirmsWrite: Bool = false) -> Channel {
        let current = channels.first(where: { $0.id == incoming.id })
        let incoming = incoming.retainingPostingPolicy(from: current)
        // 書き込みの同期確認後も、先に始まった単件取得で表示を巻き戻さない。
        if let current,
           let currentDate = current.updated_at.flatMap(ZooDate.parse),
           currentDate > (incoming.updated_at.flatMap(ZooDate.parse) ?? .distantPast) {
            var merged = incoming
            merged.channel_name = current.channel_name
            merged.description = current.description
            merged.archive_at = current.archive_at
            merged.posting_policy = current.posting_policy
            merged.updated_at = current.updated_at
            return merged
        }
        guard let written = channelWrites[incoming.id] else { return incoming }
        let caughtUp = incoming.updated_at.flatMap(ZooDate.parse).map { date in
            written.updated_at.flatMap(ZooDate.parse).map { date >= $0 } ?? false
        } ?? false
        if caughtUp || incoming == written {
            if confirmsWrite { channelWrites[incoming.id] = nil }
            return incoming
        }
        // 書き込み直後の古いshapeでは編集した項目だけを保持し、閲覧権限の属性は同期結果を使う。
        var merged = incoming
        merged.channel_name = written.channel_name
        merged.description = written.description
        merged.archive_at = written.archive_at
        return merged
    }

    private func loadMembers(channelID: String) async {
        guard active, !Task.isCancelled else { return }
        if let existing = memberRequests[channelID] {
            await existing.value
            return
        }
        let task = Task {
            defer { memberRequests[channelID] = nil }
            await fetchMembers(channelID: channelID)
        }
        memberRequests[channelID] = task
        await task.value
    }

    private func applyListedMemberships(_ states: [ChannelReadState]) {
        readListRevision = UUID()
        // 既読一覧にはアーカイブ済みのチャンネルが含まれないため、その参加状態はメンバー一覧から引き継ぐ。
        archivedIDsAtLastReadList = Set(channels.lazy.filter { $0.archive_at != nil }.map(\.id))
        // 非公開チャンネルは、サーバーが本人の参加行を確認してから一覧に載せる。
        let visiblePrivateArchives = channels.lazy.filter { $0.is_private && $0.archive_at != nil }.map(\.id)
        joinedChannelIDs = joinedChannelIDs.intersection(archivedIDsAtLastReadList)
            .union(visiblePrivateArchives).union(states.map(\.channel_id))
    }

    private func fetchMembers(channelID: String) async {
        guard let host else { return }
        let user = host.user
        let accessVersion = channelRevocationGenerations[channelID]
        let revision = memberRevisions[channelID]
        let previouslyJoined = joinedChannelIDs.contains(channelID)
        let wasArchived = channels.first(where: { $0.id == channelID })?.archive_at != nil
        let listRevision = readListRevision
        do {
            let members = try await client.members(channelID: channelID)
            var resolved: [Person] = []
            for id in Set(members.map(\.user_id)).sorted() {
                resolved.append(try await host.resolveMember(id: id))
            }
            try Task.checkCancellation()
            guard active, channelRevocationGenerations[channelID] == accessVersion,
                  memberRevisions[channelID] == revision else { return }
            let isArchived = channels.first(where: { $0.id == channelID })?.archive_at != nil
            let membershipRefreshed = readListRevision != listRevision && !archivedIDsAtLastReadList.contains(channelID)
            if previouslyJoined == joinedChannelIDs.contains(channelID),
               isArchived || (wasArchived && !membershipRefreshed) {
                if members.contains(where: { $0.user_id == user.id }) { joinedChannelIDs.insert(channelID) }
                else { joinedChannelIDs.remove(channelID) }
            }
            if !previouslyJoined, joinedChannelIDs.contains(channelID), !resolved.contains(where: { $0.id == user.id }) {
                resolved.append(user)
            }
            channelMembers[channelID] = resolved.filter { !$0.is_deactivated }.sorted {
                $0.name.localizedStandardCompare($1.name) == .orderedAscending
            }
            memberErrors[channelID] = nil
        } catch {
            guard active, !Task.isCancelled, channelRevocationGenerations[channelID] == accessVersion,
                  memberRevisions[channelID] == revision else { return }
            if case ZooError.expiredSession = error { host.report(error) }
            else { memberErrors[channelID] = "メンバーを取得できませんでした。" }
        }
    }

    public func syncObservedChannel(_ channel: Channel) -> Channel {
        record(channel, addIfMissing: false, joined: false)
    }

    public func remember(_ channel: Channel, joined: Bool) {
        guard active else { return }
        channelGeneration = UUID()
        _ = record(channel, addIfMissing: true, joined: joined)
    }

    private func record(_ channel: Channel, addIfMissing: Bool, joined: Bool) -> Channel {
        guard active, let host else { return channel }
        let index = channels.firstIndex(where: { $0.id == channel.id })
        var checked = host.applyingDowngradeCheck(channel.retainingPostingPolicy(from: index.map { channels[$0] }))
        // POST /api/dms は投稿ポリシーを返さない。DM では既定の members から変更できない。
        if joined, checked.is_dm, checked.posting_policy == nil { checked.posting_policy = "members" }
        if let index {
            channels[index] = checked
        } else if addIfMissing {
            channels.append(checked)
        }
        if joined { joinedChannelIDs.insert(checked.id) }
        send(action: .changed(checked, listed: index != nil || addIfMissing))
        return checked
    }

    private func updateChannel(_ channel: Channel, name: String, description: String) async throws {
        let name = name.trimmingCharacters(in: .whitespacesAndNewlines)
        try await mutateChannel(channel) {
            guard channel.isValidEdit(name: name, description: description) else {
                throw ZooError.auth("チャンネル名と説明を確認してください。")
            }
            return try await client.updateChannel(id: channel.id, name: name == channel.channel_name ? nil : name, description: description)
        }
    }

    public func allowsJoining(_ channel: Channel) -> Bool {
        guard active, let host else { return false }
        return !channel.is_private && !channel.is_dm && channel.archive_at == nil && channel.deleted_at == nil &&
            !host.user.is_deactivated && !host.channelBlocked(channel.id)
    }

    private func joinChannel(_ channel: Channel) async throws {
        guard let host, let current = channels.first(where: { $0.id == channel.id }), allowsJoining(current) else {
            throw ZooError.rejected(403, "このチャンネルには参加できません。")
        }
        guard !joinedChannelIDs.contains(channel.id) else { return }
        guard updatingChannels.insert(channel.id).inserted else {
            throw ZooError.rejected(409, "このチャンネルの変更が完了するまでお待ちください。")
        }
        defer { updatingChannels.remove(channel.id) }
        let accessVersion = channelRevocationGenerations[channel.id]
        try await client.joinChannel(id: channel.id)
        guard active, channelRevocationGenerations[channel.id] == accessVersion else { throw CancellationError() }
        recordChannelJoined(channel.id)
        if var members = channelMembers[channel.id], !members.contains(where: { $0.id == host.user.id }) {
            members.append(host.user)
            channelMembers[channel.id] = members.sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
        }
    }

    private func recordChannelJoined(_ id: String) {
        // 参加前に取得を始めた既読一覧で、参加済みの状態を巻き戻さない。
        readStateRevision = UUID()
        joinedChannelIDs.insert(id)
    }

    private func archiveChannel(_ channel: Channel) async throws {
        try await mutateChannel(channel) { try await client.archiveChannel(id: channel.id) }
    }

    private func unarchiveChannel(_ channel: Channel) async throws {
        try await mutateChannel(channel, allowingArchived: true) { try await client.unarchiveChannel(id: channel.id) }
    }

    private func leaveChannel(_ channel: Channel) async throws {
        guard active, let host, let current = channels.first(where: { $0.id == channel.id }),
              current.canLeave(by: host.user, joined: joinedChannelIDs.contains(channel.id)) else {
            throw ZooError.rejected(403, "この会話から退出できません。")
        }
        guard updatingChannels.insert(channel.id).inserted else {
            throw ZooError.rejected(409, "このチャンネルの変更が完了するまでお待ちください。")
        }
        defer { updatingChannels.remove(channel.id) }
        channelGeneration = UUID()
        try await client.leaveChannel(id: channel.id)
        guard active else { throw CancellationError() }
        // 実際の通信では退出の応答前に同期から失効が届く場合がある。
        if channels.contains(where: { $0.id == current.id }) { send(action: .revoke(current.id)) }
        if !current.is_private, !current.is_dm { await host.refreshAfterLeaving() }
    }

    private func changeChannelMember(_ channel: Channel, person: Person, adding: Bool) async throws {
        guard active, let host, let current = channels.first(where: { $0.id == channel.id }),
              !host.channelBlocked(channel.id),
              adding ? current.canAddMembers(by: host.user, joined: joinedChannelIDs.contains(channel.id))
                  && !person.is_bot && !person.is_deactivated : current.canRemoveMember(person, by: host.user) else {
            throw ZooError.rejected(403, "このメンバーを変更する権限がありません。")
        }
        guard updatingChannels.insert(channel.id).inserted else {
            throw ZooError.rejected(409, "このチャンネルの変更が完了するまでお待ちください。")
        }
        defer { updatingChannels.remove(channel.id) }
        let accessVersion = channelRevocationGenerations[channel.id]
        if adding { try await client.addChannelMember(id: channel.id, userID: person.id) }
        else { try await client.removeChannelMember(id: channel.id, userID: person.id) }
        try Task.checkCancellation()
        guard active, channelRevocationGenerations[channel.id] == accessVersion else { throw CancellationError() }
        var members = channelMembers[channel.id] ?? []
        members.removeAll { $0.id == person.id }
        if adding {
            members.append(person)
            if person.id == host.user.id { recordChannelJoined(channel.id) }
        }
        channelMembers[channel.id] = members.sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
        memberErrors[channel.id] = nil
        // 書き込み前に始まった一覧だけを捨て、次回の共有取得では別端末の変更も受け入れる。
        memberRevisions[channel.id] = UUID()
    }

    private func mutateChannel(_ channel: Channel, allowingArchived: Bool = false, write: () async throws -> Channel) async throws {
        guard active, let host, let current = channels.first(where: { $0.id == channel.id }),
              allowingArchived ? current.canAdminister(by: host.user) : current.canManage(by: host.user),
              !host.channelBlocked(channel.id) else {
            throw ZooError.rejected(403, "このチャンネルを変更する権限がありません。")
        }
        guard updatingChannels.insert(channel.id).inserted else {
            throw ZooError.rejected(409, "このチャンネルの変更が完了するまでお待ちください。")
        }
        defer { updatingChannels.remove(channel.id) }
        channelGeneration = UUID()
        let accessVersion = channelRevocationGenerations[channel.id]
        let written = try await write()
        try Task.checkCancellation()
        guard active, channelRevocationGenerations[channel.id] == accessVersion,
              written.id == channel.id, let index = channels.firstIndex(where: { $0.id == channel.id }),
              !host.channelBlocked(channel.id) else { throw CancellationError() }
        if let currentDate = channels[index].updated_at.flatMap(ZooDate.parse),
           let responseDate = written.updated_at.flatMap(ZooDate.parse), currentDate > responseDate { return }
        channelGeneration = UUID()
        // 更新の応答も、一覧と同じく格下げの判定を通す（暗号化チャンネルを平文として返しても、暗号化の状態を保つ）。
        let updated = host.applyingDowngradeCheck(written.retainingPostingPolicy(from: channels[index]))
        channelWrites[channel.id] = updated
        channels[index] = updated
        send(action: .changed(updated))
    }

    private func revokeChannel(_ id: String, retaining channel: Channel?) {
        channelGeneration = UUID()
        revocationGeneration = UUID()
        channelRevocationGenerations[id] = UUID()
        didRead(id)
        channels.removeAll { $0.id == id }
        if let channel {
            channels.append(channel)
            channels.sort { $0.channel_name.localizedStandardCompare($1.channel_name) == .orderedAscending }
        }
        channelWrites[id] = nil
        readUpdateError = nil
        joinedChannelIDs.remove(id)
        pinnedChannelIDs.removeAll { $0 == id }
        confirmedPinIDs.removeAll { $0 == id }
        if pendingPin?.id == id { pendingPin = nil }
        pinsVersion = nil
        memberRequests[id]?.cancel()
        channelMembers[id] = nil
        memberRevisions[id] = UUID()
        memberErrors[id] = nil
    }

    public func shutdown() {
        active = false
        directory = nil
        directoryFailed = false
        peopleDirectoryLoading = false
        directoryStamp = 0; peopleAppliedStamp = 0
        directoryLastFresh = false; lastSharedPeople = []
        sessionToken = UUID()
        directoryTask?.cancel(); directoryTask = nil
        channelGeneration = UUID()
        memberRequests.values.forEach { $0.cancel() }
        memberRequests = [:]
        pinnedChannelIDs = []
        confirmedPinIDs = []
        pendingPin = nil
        pinsError = nil
        channelMembers = [:]
        memberErrors = [:]
        pinsVersion = nil
        pinUpdateError = nil
        memberRevisions = [:]
        channels = []
        channelWrites = [:]
        unread = []
        markingReadChannelIDs = []
        readUpdateError = nil
        joinedChannelIDs = []
    }
}
