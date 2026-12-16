import Foundation

struct ShortcutRecipient: Identifiable, Hashable, Sendable {
    let id: String
    let personID: String
    let name: String
    let username: String
    /// 名簿どうしで表示名が食い違うときの、もう一方の名前。名前での検索にだけ使い、宛先は人物ごとに 1 件のまま保つ。
    var aliases: [String] = []

    func matches(_ text: String) -> Bool {
        let query = text.trimmingCharacters(in: .whitespacesAndNewlines)
        return !query.isEmpty && ([name, username] + aliases).contains {
            $0.range(of: query, options: [.caseInsensitive, .widthInsensitive], locale: .current) != nil
        }
    }

    func exactlyMatches(_ text: String) -> Bool {
        let query = text.trimmingCharacters(in: .whitespacesAndNewlines)
        return !query.isEmpty && ([name, username] + aliases).contains {
            $0.compare(query, options: [.caseInsensitive, .widthInsensitive], locale: .current) == .orderedSame
        }
    }
}

@MainActor
struct ShortcutActions {
    let workspace: WorkspaceStore

    private func check() throws {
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
            let merged = mergedCandidates(directory: Array(directory.values), shared: Array(workspace.people.values))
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
            let merged = mergedCandidates(directory: directory, shared: try await workspace.client.cachedPeople() ?? [])
            return try recipients(in: merged.people, aliases: merged.aliases)
        }
        let people = try await workspace.client.allPeople()
        return try recipients(in: people)
    }

    /// どちらが新しいか分からないため上書きせず、名前が食い違う行は両方を候補に残す（一意と断定せず選択を求める）。
    private func mergedCandidates(directory: [Person], shared: [Person]) -> (people: [Person], aliases: [String: [String]]) {
        var merged = directory
        var aliases: [String: [String]] = [:]
        let known = Dictionary(directory.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        for person in shared {
            guard let other = known[person.id] else { merged.append(person); continue }
            // 人物 ID は 1 件に保ち、食い違う名前は検索用の別名にだけ残す。
            if other.name != person.name { aliases[person.id, default: []].append(person.name) }
            if other.user_name != person.user_name { aliases[person.id, default: []].append(person.user_name) }
        }
        return (merged, aliases)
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

    private func directMessage(to recipient: ShortcutRecipient) async throws -> Channel {
        let person = try await resolve(recipient)
        let channel = try await workspace.client.directMessage(userIDs: [person.id])
        try check()
        guard channel.is_dm, channel.deleted_at == nil, channel.archive_at == nil else {
            throw ZooError.auth("この会話は利用できません。")
        }
        return channel
    }

    nonisolated static func validateMessage(_ content: String) throws {
        guard !content.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, content.unicodeScalars.count <= 40_000 else {
            throw ZooError.auth("メッセージは1文字以上、40,000文字以内で入力してください。")
        }
    }

    @discardableResult
    func send(_ content: String, to recipient: ShortcutRecipient) async throws -> Message {
        try Self.validateMessage(content)
        let generations = workspace.channelRevocationGenerations
        let channel = workspace.applyingDowngradeCheck(try await directMessage(to: recipient))
        guard workspace.isChannelAccessCurrent(channel.id, since: generations) else { throw CancellationError() }
        guard channel.canPost else { throw ZooError.auth("暗号化された会話にはSiriから送信できません。") }
        let message: Message
        do {
            message = try await workspace.client.send(id: UUID().uuidString.lowercased(), channelID: channel.id,
                                              content: content, parentID: nil, attachmentIDs: [], sensitiveAttachmentIDs: [])
        } catch {
            workspace.report(error)
            throw error
        }
        // サーバーで成立した送信を失敗に変えず、ログアウト後の画面遷移だけを抑止する。
        if !Task.isCancelled, workspace.isChannelAccessCurrent(channel.id, since: generations) { workspace.addAndOpen(channel) }
        return message
    }

    func draft(_ content: String, to recipient: ShortcutRecipient?) async throws {
        try check()
        guard content.unicodeScalars.count <= 40_000 else {
            throw ZooError.auth("メッセージは40,000文字以内で入力してください。")
        }
        guard let recipient else {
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
            return
        }
        let channel = workspace.applyingDowngradeCheck(try await directMessage(to: recipient))
        guard channel.canPost else { throw ZooError.auth("この会話には下書きを作成できません。") }
        let conversation = workspace.conversation(for: channel)
        let key = conversation.draftKey(nil)
        let existing = conversation.drafts[key] ?? ""
        guard content.isEmpty || existing.isEmpty || existing == content else {
            throw ZooError.auth("入力中の下書きがあります。Zooで内容を確認してください。")
        }
        if !content.isEmpty { conversation.drafts[key] = content }
        workspace.addAndOpen(channel)
    }

    func call(_ recipient: ShortcutRecipient, requiresLiveActivity: Bool = false) async throws {
        try check()
        guard workspace.calls.channel == nil, workspace.systemCalls?.isManagingCall != true else {
            throw ZooError.auth("別の通話や着信を終了してから、もう一度お試しください。")
        }
        let generations = workspace.channelRevocationGenerations
        let channel = workspace.applyingDowngradeCheck(try await directMessage(to: recipient))
        guard workspace.isChannelAccessCurrent(channel.id, since: generations) else { throw CancellationError() }
        workspace.addAndOpen(channel)
        try await workspace.calls.startAndWait(channel: channel, requiresLiveActivity: requiresLiveActivity)
        try check()
    }
}
