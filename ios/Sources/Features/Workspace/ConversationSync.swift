import SwiftUI

struct ConversationSync: ViewModifier {
    let workspace: WorkspaceStore
    @Environment(\.scenePhase) private var scenePhase

    private struct Authors: Equatable {
        let channelID: String
        let ids: Set<String>
    }

    private struct TypingScope: Equatable {
        let channelID: String
        let parentID: String?
    }

    private struct MessageScope: Equatable {
        let channelID: String
        let requestID: UUID
    }

    private var typingScope: TypingScope? {
        guard let store = activeConversation, store.canPost, let route = workspace.path.last else { return nil }
        switch route {
        case .channel(let id): return TypingScope(channelID: id, parentID: nil)
        case .thread(let id, let parentID, _):
            guard store.message(id: parentID) != nil else { return nil }
            return TypingScope(channelID: id, parentID: parentID)
        }
    }

    private var activeConversation: ConversationStore? {
        guard scenePhase == .active else { return nil }
        return openConversation
    }

    private var openConversation: ConversationStore? {
        guard let id = workspace.path.last?.channelID,
              let channel = workspace.channels.first(where: { $0.id == id }) else { return nil }
        return workspace.conversation(for: channel)
    }

    /// メッセージ・添付・リアクションの購読は、`.inactive`（通知センターや Siri の割り込みなど）では止めず、
    /// バックグラウンドへ移ったときだけ止める。入力中の表示や絵文字などは `.active` のときだけ動かす。
    private var feedConversation: ConversationStore? { scenePhase == .background ? nil : openConversation }

    private var feedParentID: String? {
        if case .thread(_, let parent, _) = workspace.path.last { return parent }
        return nil
    }

    func body(content: Content) -> some View {
        let store = activeConversation
        let readable = feedConversation.flatMap { !$0.blocked && ($0.channel.encrypted != true || $0.supportsEncryption) ? $0 : nil }
        let attachments = readable.flatMap { $0.needsAttachmentStream ? $0 : nil }
        let reactions = readable.flatMap { $0.needsReactionStream ? $0 : nil }
        // 入力中・メンバー・投稿者の取得は、前面（.active）の会話だけで動かす。
        let activeReadable = scenePhase == .active ? readable : nil
        let authors = activeReadable.map { Authors(channelID: $0.channel.id, ids: Set($0.messages.map(\.user_id))) }
        let needsEmojiCatalog = scenePhase == .active && (store != nil || workspace.selectedTab == .notifications || workspace.selectedTab == .search
                                                      || workspace.selectedTab == .home)
        let typing = typingScope
        let messageScope = readable.map { MessageScope(channelID: $0.channel.id, requestID: $0.syncRequest) }
        content
            .task(id: typing) {
                if let typing, let store { await store.typing.run(parentID: typing.parentID) }
            }
            .task(id: messageScope) {
                guard let readable, let messageScope else { return }
                readable.selectFeed(parentID: feedParentID)
                await readable.run()
            }
            // スレッドの開閉は、購読を張り直さずに取得する窓だけを変える。
            .onChange(of: feedParentID) { _, parentID in feedConversation?.selectFeed(parentID: parentID) }
            .task(id: activeReadable?.channel.id) { if let activeReadable { await workspace.loadMembers(channelID: activeReadable.channel.id) } }
            // 鍵が届いた、解錠した：読めなかったメッセージを読み直す。
            .task(id: readable?.decryptionRevision) { readable?.redecrypt() }
            .task(id: attachments?.syncRequest) { await attachments?.runAttachments() }
            .task(id: reactions?.syncRequest) { await reactions?.runReactions() }
            .task(id: readable?.reactionResyncTicket) {
                guard let readable, let ticket = readable.reactionResyncTicket else { return }
                do { try await Task.sleep(for: .seconds(15)) } catch { return }
                if readable.reactionResyncTicket == ticket { readable.retryAccess() }
            }
            .task(id: needsEmojiCatalog) {
                guard needsEmojiCatalog else { return }
                async let emojis: Void = workspace.loadEmojis()
                async let accounts: Void = workspace.loadEmojiAccounts()
                _ = await (emojis, accounts)
            }
            .task(id: authors) {
                if let activeReadable { await workspace.resolveAuthors(in: activeReadable.messages) }
            }
    }
}
