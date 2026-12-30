import SwiftUI

struct PeopleView: View {
    let workspace: WorkspaceStore
    var draftContent: String? = nil
    @Environment(\.dismiss) private var dismiss
    @State private var search = ""
    @State private var recipients: Set<String> = []
    @State private var submitting = false
    @State private var encrypted = false
    @State private var confirmingEncryptDM = false
    @State private var error: String?

    /// 宛先にできるか。Bot は、DM を受け付ける App の Bot（`bot_dm_enabled`）だけを、暗号化しない新規 DM で選べる
    /// （暗号化 DM には Bot を入れない）。暗号化に切り替えると、選んであった Bot は `eligibleIDs` の変化で外れる。
    private func eligible(_ person: Person) -> Bool {
        // 自分は、自分自身との DM（メモ用）の宛先として、単独でだけ選べる（ショートカットの下書きは除く）。
        if person.id == workspace.user.id {
            return draftContent == nil && !person.is_deactivated &&
                (recipients.isEmpty || recipients == [workspace.user.id])
        }
        guard !person.is_deactivated else { return false }
        return !person.is_bot || (draftContent == nil && !encrypted && person.bot_dm_enabled)
    }

    private var eligibleIDs: Set<String> {
        Set(workspace.directoryPeople.filter { eligible($0) }.map(\.id))
    }

    private var candidates: [Person] {
        workspace.directoryPeople.filter {
            eligible($0) &&
            (recipients.contains($0.id) || search.isEmpty || $0.name.localizedStandardContains(search) ||
             $0.user_name.localizedStandardContains(search))
        }.sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
    }

    private var hasExistingPlainDM: Bool {
        guard recipients.count == 1, let targetID = recipients.first else { return false }
        return Channel.hasExistingPlainOneToOneDM(in: workspace.channels, currentUserID: workspace.user.id, targetUserID: targetID)
    }

    /// 退出済みの平文 DM や同期前の状態では一覧に現れないため、暗号化済みの 1 対 1 DM が
    /// ローカル一覧で確認できる場合以外は確認ダイアログを挟む。
    private var needsEncryptConfirm: Bool {
        guard draftContent == nil, encrypted, recipients.count == 1, let targetID = recipients.first else { return false }
        return !Channel.hasExistingEncryptedOneToOneDM(in: workspace.channels, currentUserID: workspace.user.id, targetUserID: targetID)
    }

    var body: some View {
        NavigationStack {
            AppList {
                if let error { Text(error).foregroundStyle(.red) }
                if workspace.peopleDirectoryLoading {
                    Section { ProgressView(workspace.directory == nil ? "全員の一覧を取得中…" : "一覧を更新中…") }
                } else if workspace.directoryFailed {
                    Section {
                        Text(workspace.directory == nil
                             ? "全員の一覧を取得できませんでした。同じチャンネルのメンバーだけを表示しています。"
                             : "最新の一覧を取得できませんでした。前回取得した一覧を表示しています。").foregroundStyle(.secondary)
                        Button("再読み込み") { Task { await workspace.loadDirectory() } }
                    }
                }
                if draftContent == nil, workspace.e2ee != nil {
                    Section {
                        Toggle("暗号化", isOn: $encrypted).accessibilityIdentifier("dm-encrypted")
                    } footer: { Text("暗号化したDMは、あとから暗号化をやめられません。1対1のDMがすでにある場合は、そのDMが暗号化に切り替わります。サーバーにも、運営にも本文は読めません。") }
                }
                Section(draftContent == nil ? "宛先（9人まで）" : "宛先") {
                    ForEach(candidates) { person in
                        let selected = recipients.contains(person.id)
                        Button {
                            if selected { recipients.remove(person.id) }
                            else if person.id == workspace.user.id { recipients = [person.id] }
                            else { recipients.insert(person.id) }
                        } label: {
                            HStack {
                                PersonRow(person: person, suffix: person.id == workspace.user.id ? "（自分）" : nil, workspace: workspace)
                                    .foregroundStyle(.primary)
                                Spacer()
                                Image(systemName: selected ? "checkmark.circle.fill" : "circle")
                            }
                        }
                        .disabled(!selected && recipients.count >= (draftContent == nil ? 9 : 1))
                        .accessibilityAddTraits(selected ? .isSelected : [])
                        .accessibilityIdentifier("dm-recipient-\(person.id)")
                    }
                }
            }
            .disabled(submitting)
            .onChange(of: eligibleIDs, initial: true) { _, ids in recipients.formIntersection(ids) }
            .appSearch(text: $search, prompt: "名前を検索", identifier: "people") {
                Button("開始") {
                    if needsEncryptConfirm {
                        confirmingEncryptDM = true
                    } else {
                        submitting = true
                    }
                }
                    .disabled(recipients.isEmpty || submitting)
                    .accessibilityIdentifier("start-dm")
            }
            .alert("このDMを暗号化しますか？", isPresented: $confirmingEncryptDM) {
                Button("キャンセル", role: .cancel) {}
                Button("暗号化する", role: .destructive) { submitting = true }
            } message: {
                Text(hasExistingPlainDM
                    ? "一度暗号化すると、もとの平文には戻せません。\n暗号化する前のメッセージは「ここから暗号化されています」の区切りの前にそのまま残ります（あとから編集できません）。\nこれから送るメッセージは、確認済みの端末だけが読めます。"
                    : "同じ相手との平文DMがすでにある場合は、そのDMが暗号化に切り替わり、もとの平文には戻せません。\n暗号化する前のメッセージは「ここから暗号化されています」の区切りの前にそのまま残ります（あとから編集できません）。\nこれから送るメッセージは、確認済みの端末だけが読めます。")
            }
            .task { await workspace.loadDirectory() }
            .task { await workspace.loadStatusEmojis() }
            .navigationTitle("新しいDM").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { AppCloseButton { dismiss() } }
            }
            .task(id: submitting) {
                guard submitting else { return }
                defer { submitting = false }
                do {
                    recipients.formIntersection(eligibleIDs)
                    let ids = recipients.sorted()
                    guard !ids.isEmpty else { throw ZooError.auth("宛先を選び直してください。") }
                    if let draftContent {
                        let actions = ShortcutActions(workspace: workspace)
                        let targets = try actions.recipients(in: workspace.directoryPeople).filter { recipients.contains($0.personID) }
                        guard ids.count == 1, targets.count == 1, let target = targets.first else {
                            throw ZooError.auth("宛先を1人選び直してください。")
                        }
                        try await actions.draft(draftContent, to: target)
                    } else {
                        let channel = try await workspace.client.directMessage(userIDs: ids, encrypted: encrypted)
                        try Task.checkCancellation()
                        workspace.addAndOpen(channel, members: Array(Set(ids + [workspace.user.id])))
                    }
                    dismiss()
                } catch {
                    if !Task.isCancelled { self.error = error.localizedDescription; workspace.report(error) }
                }
            }
        }
    }
}
