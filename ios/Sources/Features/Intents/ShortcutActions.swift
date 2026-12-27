import Foundation
import ZooCore

typealias ShortcutRecipient = ZooCore.ShortcutRecipient

@MainActor
struct ShortcutActions: ShortcutHost {
    private typealias Flow = ShortcutFlow<Self>
    private var flow: Flow { Flow(host: self) }
    let workspace: WorkspaceStore

    func check() throws {
        try Task.checkCancellation()
        guard workspace.active, !workspace.user.is_deactivated else { throw ZooError.expiredSession }
    }

    private func identifier(_ personID: String) -> String {
        "\(workspace.client.serverURL)|\(workspace.user.id)|\(personID)"
    }

    /// `requiresCurrent` は、名前で宛先を探すとき真にする。名簿の更新を確認できなければ失敗させる。
    /// 選択済みの ID で引くときは偽にし、取得済みの名簿で照合する（送信前に `resolve` が有効性を確認する）。
    func recipients(requiresCurrent: Bool = true) async throws -> [ShortcutRecipient] {
        try check()
        // Siriの宛先照合は同期済み一覧で行い、短時間のバックグラウンド実行で全件通信を始めない。
        // 実際に送信する直前にはresolveで相手の有効性をサーバーへ再確認する。
        // 共有ユーザーだけの一覧では同名の別人を見落とすため、名前の一意性は全件の名簿で判定する。
        if workspace.hasLoaded {
            // 名前の一意性は最新の全件名簿で確認する（更新は最大 2 秒待つ）。
            // 最新を確認できないまま名前だけで宛先を確定しない（同名の別人への誤送信を防ぐ）。
            if requiresCurrent {
                guard await refreshDirectory() else { throw URLError(.timedOut) }
            }
            // 全件名簿がまだないときは、保存済みの名簿で選択済み ID を照合する（共有ユーザーだけに絞らない）。
            var stored = workspace.directory == nil ? try await workspace.client.cachedDirectory() : nil
            // 旧版で保存したショートカットなど、全件名簿がまだ保存されていないときは、取得を試みる（失敗したら共有ユーザーで続ける）。
            if workspace.directory == nil, stored == nil { stored = try? await workspace.client.directorySnapshot().people }
            let directory = workspace.directory ?? stored.map { Dictionary($0.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first }) } ?? workspace.people
            let merged = Flow.mergedCandidates(directory: Array(directory.values), shared: Array(workspace.people.values))
            return try recipients(in: merged.people, aliases: merged.aliases)
        }
        if requiresCurrent {
            // 名前で照合するときは、読み込み前も最新の全件名簿を確認できた場合だけ宛先を確定する。
            // 進行中の取得（Siri の語彙更新など）と共有し、同じ全件名簿を重ねて取得しない。
            // 読み込み前は時間で打ち切らず、取得の完了を待ってから鮮度を判定する。
            await workspace.loadDirectory()
            guard workspace.directoryLastFresh, let directory = workspace.directory else { throw URLError(.notConnectedToInternet) }
            return try recipients(in: Array(directory.values))
        }
        if let directory = try await workspace.client.cachedDirectory() {
            let merged = Flow.mergedCandidates(directory: directory, shared: try await workspace.client.cachedPeople() ?? [])
            return try recipients(in: merged.people, aliases: merged.aliases)
        }
        let people = try await workspace.client.allPeople()
        return try recipients(in: people)
    }

    /// 選択済みの宛先 ID で引く。名簿にいない ID は、現在のアカウントのものであれば相手を個別に取得して候補に加える
    /// （全件名簿を取得できなくても、共有チャンネルのない相手へ送れるようにする）。
    func recipients(including identifiers: [String]) async throws -> [ShortcutRecipient] {
        try check()
        // 全件の取得は待たず、メモリと保存済みの名簿だけで探す。
        var pool = workspace.people
        if let directory = workspace.directory { pool.merge(directory) { _, new in new } }
        else if let stored = try? await workspace.client.cachedDirectory() {
            for person in stored where pool[person.id] == nil { pool[person.id] = person }
        }
        // 共有ユーザーだけに保存されている相手もあるため、保存済みの共有名簿も照合に使う。
        if let shared = try? await workspace.client.cachedPeople() {
            for person in shared where pool[person.id] == nil { pool[person.id] = person }
        }
        var result = try recipients(in: Array(pool.values))
        let prefix = identifier("")
        for id in Set(identifiers) where id.hasPrefix(prefix) && !result.contains(where: { $0.id == id }) {
            let personID = String(id.dropFirst(prefix.count))
            guard MessageLinks.validID(personID) else { continue }
            do {
                let person = try await workspace.client.person(id: personID)
                guard person.id == personID else { continue }
                result += try recipients(in: [person])
            } catch ZooError.rejected(let code, _) where code == 403 || code == 404 {
                continue  // 見つからない・閲覧できない相手は候補から外す。通信の失敗は呼び出し元へ伝える。
            }
        }
        return result
    }

    /// 全件名簿の更新を最大 2 秒だけ待つ。
    private func refreshDirectory() async -> Bool {
        let workspace = workspace
        let finished = AsyncStream<Void>.makeStream()
        let load = Task { await workspace.loadDirectory(); finished.continuation.yield() }
        let timer = Task { try? await Task.sleep(for: .seconds(2)); finished.continuation.yield() }
        for await _ in finished.stream { break }
        timer.cancel()
        _ = load
        return workspace.directoryLastFresh
    }

    func recipients(in people: [Person], aliases: [String: [String]] = [:]) throws -> [ShortcutRecipient] {
        try check()
        return people.filter { !$0.is_bot && !$0.is_deactivated && $0.id != workspace.user.id }.map {
            ShortcutRecipient(id: identifier($0.id), personID: $0.id, name: $0.name, username: $0.user_name,
                              aliases: aliases[$0.id] ?? [])
        }.sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
    }

    func resolve(_ recipient: ShortcutRecipient) async throws -> Person {
        try check()
        // 保存済みのショートカットを別アカウントで実行しても送信先を引き継がない。
        guard recipient.id == identifier(recipient.personID) else {
            throw ZooError.auth("この宛先は別のアカウントのものです。宛先を選び直してください。")
        }
        let person = try await workspace.client.person(id: recipient.personID)
        try check()
        guard person.id == recipient.personID, !person.is_bot, !person.is_deactivated, person.id != workspace.user.id else {
            throw ZooError.auth("このメンバーには送信・発信できません。宛先を選び直してください。")
        }
        return person
    }

    func directMessage(to person: Person) async throws -> Channel {
        let channel = try await workspace.client.directMessage(userIDs: [person.id])
        try check()
        guard channel.is_dm, channel.deleted_at == nil, channel.archive_at == nil else {
            throw ZooError.auth("この会話は利用できません。")
        }
        return workspace.syncObservedChannel(channel)
    }

    nonisolated static func validateMessage(_ content: String) throws { try Flow.validateMessage(content) }

    @discardableResult
    func send(_ content: String, to recipient: ShortcutRecipient) async throws -> Message {
        try await flow.send(content, to: recipient)
    }

    func draft(_ content: String, to recipient: ShortcutRecipient?) async throws {
        try await flow.draft(content, to: recipient)
    }

    func call(_ recipient: ShortcutRecipient, requiresLiveActivity: Bool = false) async throws {
        try await flow.call(recipient, requiresLiveActivity: requiresLiveActivity)
    }

    var channelRevocationGenerations: [String: UUID] { workspace.channelRevocationGenerations }
    var busyCalling: Bool { workspace.calls.channel != nil || workspace.systemCalls?.isManagingCall == true }

    func isChannelAccessCurrent(_ id: String, since generations: [String: UUID]) -> Bool {
        workspace.isChannelAccessCurrent(id, since: generations)
    }
    func openChannel(_ channel: Channel) { workspace.addAndOpen(channel) }

    func post(_ content: String, channel: Channel) async throws -> Message {
        do {
            return try await workspace.client.send(id: UUID().uuidString.lowercased(), channelID: channel.id,
                content: content, parentID: nil, attachmentIDs: [], sensitiveAttachmentIDs: [])
        } catch {
            workspace.report(error)
            throw error
        }
    }

    func beginDraft(_ content: String) throws {
        // 下書きスキーマは画面での編集に引き継ぐため、未指定の宛先をSiriで聞き返さない。
        if let sheet = workspace.presentedSheet {
            if content.isEmpty { return }
            guard case .draftDirectMessage(let existing) = sheet, existing.isEmpty || existing == content else {
                throw ZooError.auth("入力中の画面があります。Zooで内容を確認してください。")
            }
            if existing == content { return }
        }
        workspace.selectedTab = .directMessages
        workspace.presentedSheet = .draftDirectMessage(content)
    }

    func draftText(in channel: Channel) -> String {
        let conversation = workspace.conversation(for: channel)
        return conversation.drafts[conversation.draftKey(nil)] ?? ""
    }

    func writeDraft(_ content: String, in channel: Channel) async throws {
        let conversation = workspace.conversation(for: channel)
        conversation.drafts[conversation.draftKey(nil)] = content
    }

    func startCall(_ channel: Channel, requiresLiveActivity: Bool) async throws {
        try await workspace.calls.startAndWait(channel: channel, requiresLiveActivity: requiresLiveActivity)
    }
}
