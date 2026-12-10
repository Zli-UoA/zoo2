import Foundation

struct ShortcutRecipient: Identifiable, Hashable, Sendable {
    let id: String
    let personID: String
    let name: String
    let username: String

    func matches(_ text: String) -> Bool {
        let query = text.trimmingCharacters(in: .whitespacesAndNewlines)
        return !query.isEmpty && [name, username].contains {
            $0.range(of: query, options: [.caseInsensitive, .widthInsensitive], locale: .current) != nil
        }
    }

    func exactlyMatches(_ text: String) -> Bool {
        let query = text.trimmingCharacters(in: .whitespacesAndNewlines)
        return !query.isEmpty && [name, username].contains {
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

    func recipients() async throws -> [ShortcutRecipient] {
        try check()
        // Siriの宛先照合は同期済み一覧で行い、短時間のバックグラウンド実行で全件通信を始めない。
        // 実際に送信する直前にはresolveで相手の有効性をサーバーへ再確認する。
        // 共有ユーザーだけの一覧では同名の別人を見落とすため、名前の一意性は全件の名簿で判定する。
        if workspace.hasLoaded {
            // 取得済みの名簿があれば通信を待たずに使い、更新は別に進める。
            if let directory = workspace.directory {
                Task { await workspace.loadDirectory() }
                return try recipients(in: Array(directory.values))
            }
            await workspace.loadDirectory()
            if let directory = workspace.directory { return try recipients(in: Array(directory.values)) }
        }
        if let directory = try await workspace.client.cachedDirectory() {
            // 全件名簿の保存後に共有ユーザーへ加わった同名の別人を見落とさないよう、新しい共有ユーザーの保存分を重ねる。
            // どちらが新しいか分からないため上書きせず、名前が食い違う行は両方を候補に残す（一意と断定せず選択を求める）。
            var merged = directory
            for person in try await workspace.client.cachedPeople() ?? [] {
                let known = directory.filter { $0.id == person.id }
                if known.isEmpty || !known.contains(where: { $0.name == person.name && $0.user_name == person.user_name }) {
                    merged.append(person)
                }
            }
            return try recipients(in: merged)
        }
        let people = try await workspace.client.allPeople()
        return try recipients(in: people)
    }

    func recipients(in people: [Person]) throws -> [ShortcutRecipient] {
        try check()
        return people.filter { !$0.is_bot && !$0.is_deactivated && $0.id != workspace.user.id }.map {
            ShortcutRecipient(id: identifier($0.id), personID: $0.id, name: $0.name, username: $0.user_name)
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
        let channel = try await directMessage(to: recipient)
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
        let channel = try await directMessage(to: recipient)
        guard workspace.isChannelAccessCurrent(channel.id, since: generations) else { throw CancellationError() }
        workspace.addAndOpen(channel)
        try await workspace.calls.startAndWait(channel: channel, requiresLiveActivity: requiresLiveActivity)
        try check()
    }
}
