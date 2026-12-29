import SwiftUI

extension Channel {
    func leaveConfirmation(peer: Person?, selfUserID: String? = nil) -> String {
        // 自分自身との DM（メモ用）。再開に共有チャンネルの条件はない（ゲストも作れる）。
        if let selfUserID, isSelfDM(userID: selfUserID) {
            if encrypted != true {
                return "退出すると、このメモを開けなくなります。新しいDMで自分を選ぶか、DM一覧の「自分」から元のメモを再開できます（同じ宛先の暗号化メモがある場合はそちらが開き、この平文の履歴は再開できません）。"
            }
            return "退出すると、このメモを開けなくなります。新しいDMで自分を選ぶか、DM一覧の「自分」から、元のメモを再開できます。"
        }
        if isGroupDM { return "退出すると、このグループDMの履歴を開けなくなります。同じメンバーを選び直すと、新しい会話が始まります。" }
        if is_dm {
            guard let peer, !peer.is_bot, !peer.is_deactivated else {
                return "この相手は現在、iOSの宛先一覧で選べません。退出すると、iOSからこの会話を再開できない場合があります。"
            }
            let reopen = encrypted != true
                ? "同じ相手を選ぶと、元の会話を再開できます（同じ相手との暗号化されたDMがある場合はそちらが開き、この平文の履歴は再開できません）。"
                : "同じ相手を選ぶと、元の会話を再開できます。"
            return reopen + "ゲストの場合は、退出後も相手と別の会話を共有している必要があります。"
        }
        if archive_at != nil {
            let reopen = "再参加するには、作成者または管理者によるアーカイブ解除が必要です。"
            return reopen + (is_private ? "解除後に招待を受けてください。" : "ゲストの再参加には、解除後に招待も必要です。")
        }
        if is_private { return "再び参加するには招待が必要です。" }
        return "退出すると通知が止まります。通常のメンバーはあとから参加し直せます。ゲストの再参加には招待が必要です。"
    }
}

struct ChannelDetailsView: View {
    let channel: Channel
    let workspace: WorkspaceStore
    @Environment(\.dismiss) private var dismiss
    @State private var requestedPin: Bool?
    @State private var editing = false
    @State private var confirmingArchive = false
    @State private var archiving = false
    @State private var showingAddMember = false
    @State private var confirmingLeave = false
    @State private var memberDetail: Person?
    @State private var leaving = false
    @State private var memberToRemove: Person?
    @State private var removingMember: Person?
    @State private var error: String?

    private var pinned: Bool { workspace.pinnedChannelIDs.contains(channel.id) }
    private var notifications: ChannelNotifications { workspace.channelNotifications }
    private var currentChannel: Channel { workspace.channels.first { $0.id == channel.id } ?? channel }

    var body: some View {
        let channel = currentChannel
        NavigationStack {
            AppForm {
                Section("会話について") {
                    Label(workspace.name(for: channel), systemImage: channel.symbol).font(.headline)
                    if let description = channel.description, !description.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        Text(description).textSelection(.enabled)
                    } else {
                        LabeledContent("説明", value: "なし")
                    }
                    LabeledContent("種類", value: channel.is_dm ? "ダイレクトメッセージ" : channel.is_private ? "非公開チャンネル" : "公開チャンネル")
                    if channel.archive_at != nil { Label("アーカイブ済み", systemImage: "archivebox") }
                    if channel.encrypted == true { Label("暗号化された会話", systemImage: "lock.shield") }
                    ChannelLinkCopyButton(channel: channel, serverURL: workspace.client.serverURL)
                    Toggle("ピン留め", isOn: Binding(get: { requestedPin ?? pinned }, set: { value in
                        requestedPin = value
                        Task {
                            await workspace.setChannelPinned(channel, pinned: value)
                            requestedPin = nil
                        }
                    }))
                    .disabled(requestedPin != nil || workspace.updatingPin || channel.deleted_at != nil || (!pinned && channel.archive_at != nil))
                    .accessibilityIdentifier("channel-pin-toggle")
                    if requestedPin != nil || workspace.updatingPin { ProgressView("保存中…") }
                    if let error = workspace.pinUpdateError {
                        Label(error, systemImage: "exclamationmark.circle").foregroundStyle(.red)
                    }
                }
                if channel.deleted_at == nil, workspace.joinedChannelIDs.contains(channel.id) {
                    Section {
                        if let level = notifications.level(for: channel.id) {
                            Picker("通知", selection: Binding(get: { notifications.level(for: channel.id) ?? level }, set: { value in
                                Task { await notifications.save(value, channelID: channel.id) }
                            })) {
                                ForEach(ChannelNotificationLevel.allCases, id: \.self) { level in
                                    Text(level.title).tag(level)
                                }
                            }
                            .accessibilityIdentifier("channel-notification-level")
                            .accessibilityValue(notifications.level(for: channel.id)?.title ?? level.title)
                            .disabled(notifications.loading.contains(channel.id) || notifications.saving.contains(channel.id))
                        } else if notifications.errors[channel.id] == nil {
                            ProgressView("通知設定を読み込み中…").frame(maxWidth: .infinity)
                        }
                        if notifications.saving.contains(channel.id) { ProgressView("保存中…") }
                        if let error = notifications.errors[channel.id] {
                            Text(error).foregroundStyle(.red)
                            Button("通知設定を再読み込み") { Task { await notifications.load(channel.id) } }
                        }
                        if let error = notifications.syncError { Text(error).foregroundStyle(.secondary) }
                    } header: {
                        Text("この会話の通知")
                    } footer: {
                        Text("既定ではメンション・参加中スレッドの返信・DM・リアクションを通知します。ミュート中も、自分宛てやチャンネル全体への明示メンションと不在着信は届きます。暗号化された会話でもすべてのメッセージを選べます。端末で復号できる場合は通知に本文が表示されます。")
                    }
                    .task { await notifications.load(channel.id) }
                }
                if channel.canAdminister(by: workspace.user) {
                    Section("チャンネルの管理") {
                        if channel.archive_at == nil {
                            Button("名前と説明を編集", systemImage: "pencil") { editing = true }
                                .accessibilityIdentifier("edit-channel")
                        }
                        Button(channel.archive_at == nil ? "チャンネルをアーカイブ" : "アーカイブを解除",
                               systemImage: "archivebox", role: channel.archive_at == nil ? .destructive : nil) { confirmingArchive = true }
                            .accessibilityIdentifier(channel.archive_at == nil ? "archive-channel" : "unarchive-channel")
                            .confirmationDialog(channel.archive_at == nil ? "このチャンネルをアーカイブしますか？" : "アーカイブを解除しますか？",
                                                isPresented: $confirmingArchive, titleVisibility: .visible) {
                                Button(channel.archive_at == nil ? "アーカイブ" : "解除", role: channel.archive_at == nil ? .destructive : nil) { archiving = true }
                            } message: {
                                Text(channel.archive_at == nil ? "新しい投稿と通話を停止します。過去のメッセージは引き続き閲覧できます。" : "メンバーが再び投稿・通話できるようになります。")
                            }
                    }
                    .disabled(workspace.updatingChannels.contains(channel.id))
                }
                if let error { Text(error).foregroundStyle(.red).accessibilityIdentifier("channel-management-error") }
                Section("メンバー") {
                    if let error = workspace.memberErrors[channel.id] {
                        Text(error).foregroundStyle(.secondary)
                        Button("再読み込み") { Task { await workspace.loadMembers(channelID: channel.id) } }
                    } else if let members = workspace.channelMembers[channel.id] {
                        Text("\(members.count)人").foregroundStyle(.secondary)
                        ForEach(members) { member in
                            // 名簿（共有名簿・全件名簿）に同じ人がいれば、その値（ステータスなど）を使う。期限の監視も同じ順で決める。
                            let person = workspace.statusRow(member)
                            HStack {
                                Button { memberDetail = person } label: {
                                    PersonRow(person: person, workspace: workspace, presenceChannelID: channel.id)
                                        .frame(maxWidth: .infinity, alignment: .leading).contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                                .accessibilityIdentifier("channel-member-\(person.id)")
                                if channel.canRemoveMember(person, by: workspace.user) {
                                    Spacer()
                                    Button("\(person.name)を削除", systemImage: "person.badge.minus", role: .destructive) {
                                        memberToRemove = person
                                    }
                                    .labelStyle(.iconOnly)
                                    // 同じ行のメンバー詳細のボタンと、押した位置で区別する。
                                    .buttonStyle(.borderless)
                                    .accessibilityIdentifier("remove-channel-member-\(person.id)")
                                    .confirmationDialog("\(person.name)をチャンネルから削除しますか？", isPresented: Binding(
                                        get: { memberToRemove?.id == person.id },
                                        set: { if !$0 { memberToRemove = nil } }
                                    ), titleVisibility: .visible) {
                                        Button("削除", role: .destructive) { removingMember = person }
                                    } message: { Text("このメンバーはチャンネルから退出します。") }
                                }
                            }
                        }
                        if channel.canAddMembers(by: workspace.user, joined: workspace.joinedChannelIDs.contains(channel.id)) {
                            Button("メンバーを追加", systemImage: "person.badge.plus") { showingAddMember = true }
                                .accessibilityIdentifier("add-channel-member")
                        }
                    } else { ProgressView("メンバーを読み込み中…").frame(maxWidth: .infinity) }
                }
                if workspace.joinedChannelIDs.contains(channel.id) {
                    Section {
                        Button("会話から退出", systemImage: "rectangle.portrait.and.arrow.right", role: .destructive) { confirmingLeave = true }
                            .disabled(!channel.canLeave(by: workspace.user, joined: true))
                            .accessibilityIdentifier("leave-channel")
                            .confirmationDialog("この会話から退出しますか？", isPresented: $confirmingLeave, titleVisibility: .visible) {
                                Button("退出", role: .destructive) { leaving = true }
                            } message: { Text(channel.leaveConfirmation(peer: workspace.directMessagePeer(for: channel), selfUserID: workspace.user.id)) }
                    } footer: {
                        if !channel.is_dm && channel.created_user_id == workspace.user.id { Text("チャンネルの作成者は退出できません。") }
                    }
                }
                if archiving || leaving || removingMember != nil { ProgressView("変更中…") }
            }
            .disabled(!workspace.active || workspace.updatingChannels.contains(channel.id) || archiving || leaving || removingMember != nil)
            .navigationTitle("チャンネル詳細").navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { AppCloseButton { dismiss() }.disabled(archiving || leaving || removingMember != nil) } }
            // 表示中のメンバー一覧のうち、名簿から読めない行の期限で表示を消せるようにする。
            .statusExpiries(workspace.channelMembers[channel.id] ?? [], workspace: workspace)
            .task {
                await workspace.loadMembers(channelID: channel.id)
                #if DEBUG
                if workspace.captureMemberStatus {
                    workspace.captureMemberStatus = false
                    let members = workspace.channelMembers[channel.id] ?? []
                    // 撮影の画像と確認を固定するため、期限つきのステータスの人（固定データのさくら）を選ぶ。
                    memberDetail = members.first(where: { $0.id != workspace.user.id && $0.status(at: .now)?.expiresAt != nil })
                }
                if workspace.captureMemberLocalTime {
                    workspace.captureMemberLocalTime = false
                    // 撮影の画像を固定するため、カトマンズ（UTC+05:45）の固定データのあおいを選ぶ。
                    memberDetail = workspace.channelMembers[channel.id]?.first(where: { $0.user_name == "aoi" })
                }
                #endif
            }
            .sheet(item: $memberDetail) { person in MemberStatusView(person: person, workspace: workspace, channelID: channel.id) }
            .sheet(isPresented: $editing) { ChannelEditor(channel: currentChannel, workspace: workspace) }
            .sheet(isPresented: $showingAddMember) { AddChannelMemberView(channel: currentChannel, workspace: workspace) }
            .task(id: archiving) {
                guard archiving else { return }
                error = nil
                defer { archiving = false }
                do {
                    if channel.archive_at == nil { try await workspace.archiveChannel(channel) }
                    else { try await workspace.unarchiveChannel(channel) }
                    dismiss()
                } catch {
                    if !Task.isCancelled { self.error = error.localizedDescription }
                    if case ZooError.expiredSession = error { workspace.report(error) }
                }
            }
            .task(id: leaving) {
                guard leaving else { return }
                error = nil
                defer { leaving = false }
                do { try await workspace.leaveChannel(channel); dismiss() }
                catch {
                    if !Task.isCancelled { self.error = error.localizedDescription }
                    if case ZooError.expiredSession = error { workspace.report(error) }
                }
            }
            .task(id: removingMember?.id) {
                guard let person = removingMember else { return }
                error = nil
                defer { removingMember = nil }
                do { try await workspace.changeChannelMember(channel, person: person, adding: false) }
                catch {
                    if !Task.isCancelled { self.error = error.localizedDescription }
                    if case ZooError.expiredSession = error { workspace.report(error) }
                }
            }
            .interactiveDismissDisabled(archiving || leaving || removingMember != nil)
        }
    }
}

private struct ChannelEditor: View {
    let channel: Channel
    let workspace: WorkspaceStore
    @Environment(\.dismiss) private var dismiss
    @State private var name: String
    @State private var description: String
    @State private var saving = false
    @State private var error: String?

    init(channel: Channel, workspace: WorkspaceStore) {
        self.channel = channel
        self.workspace = workspace
        _name = State(initialValue: channel.channel_name)
        _description = State(initialValue: channel.description ?? "")
    }

    private var trimmedName: String { name.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var valid: Bool {
        let name = trimmedName
        let unchangedName = name == channel.channel_name
        let validName = !name.isEmpty && name.unicodeScalars.count <= 80 &&
            !["all", "channel", "everyone", "here", "general"].contains(name) &&
            name.range(of: #"\A[\p{L}\p{M}\p{N}_-]+\z"#, options: .regularExpression) != nil
        return (unchangedName || validName) && description.unicodeScalars.count <= 250 &&
            (name != channel.channel_name || description != (channel.description ?? ""))
    }

    var body: some View {
        NavigationStack {
            AppForm {
                Section {
                    TextField("チャンネル名", text: $name).textInputAutocapitalization(.never).autocorrectionDisabled()
                        .accessibilityIdentifier("edit-channel-name")
                    TextField("説明", text: $description, axis: .vertical).lineLimit(3...6)
                        .accessibilityIdentifier("edit-channel-description")
                } footer: {
                    Text("名前は80文字以内の文字・数字・ハイフン・アンダースコア、説明は250文字以内で入力してください。")
                }
                if let error { Text(error).foregroundStyle(.red).accessibilityIdentifier("channel-edit-error") }
            }
            .disabled(saving)
            .navigationTitle("チャンネルを編集").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("キャンセル") { dismiss() }.disabled(saving) }
                ToolbarItem(placement: .confirmationAction) {
                    Button("保存") { saving = true }.disabled(!valid || saving)
                        .accessibilityIdentifier("save-channel")
                }
            }
            .task(id: saving) {
                guard saving else { return }
                defer { saving = false }
                do {
                    try await workspace.updateChannel(channel, name: trimmedName, description: description)
                    dismiss()
                } catch {
                    if !Task.isCancelled { self.error = error.localizedDescription }
                    if case ZooError.expiredSession = error { workspace.report(error) }
                }
            }
            .interactiveDismissDisabled(saving)
        }
    }
}

struct ChannelLinkCopyButton: View {
    let channel: Channel
    let serverURL: String

    var body: some View {
        if channel.deleted_at == nil, let url = MessageLink.url(serverURL: serverURL, channelID: channel.id) {
            Button("チャンネルリンクをコピー", systemImage: "link") {
                UIPasteboard.general.string = url.absoluteString
            }
            .accessibilityIdentifier("copy-channel-link")
        }
    }
}

struct ChannelPinButton: View {
    let channel: Channel
    let workspace: WorkspaceStore

    var body: some View {
        let pinned = workspace.pinnedChannelIDs.contains(channel.id)
        Button(pinned ? "ピン留めを解除" : "ピン留め", systemImage: pinned ? "pin.slash" : "pin") {
            Task { await workspace.setChannelPinned(channel, pinned: !pinned) }
        }
        .disabled(workspace.updatingPin || channel.deleted_at != nil || (!pinned && channel.archive_at != nil))
        .accessibilityIdentifier("toggle-channel-pin")
    }
}

struct PersonRow: View {
    let person: Person
    /// 名前の後ろに付ける印（自分自身との DM の宛先で「（自分）」）。
    var suffix: String? = nil
    /// 渡したときは、名前の横にステータスの絵文字を出す（期限は `statusNow` で判定）。
    var workspace: WorkspaceStore? = nil
    /// 渡したときは、アバターに在席のランプを付ける（メンバー一覧。ゲストの照会に使う共有のチャンネル）。
    var presenceChannelID: String? = nil
    var body: some View {
        HStack(spacing: AppDesign.spacing) {
            if let workspace, let presenceChannelID {
                PresenceAvatar(person: person, workspace: workspace, channelID: presenceChannelID)
            } else {
                AvatarView(name: person.name, url: person.avatarURL)
            }
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 4) {
                    Text(person.name + (suffix ?? ""))
                    if let workspace, let emoji = person.status(at: workspace.statusNow)?.emoji, !emoji.isEmpty {
                        StatusEmojiView(emoji: emoji, workspace: workspace)
                    }
                }
                Text("@\(person.user_name)").font(.caption).foregroundStyle(.secondary)
            }
            if person.is_bot { Text("アプリ").font(.caption).foregroundStyle(.secondary) }
        }
    }
}
