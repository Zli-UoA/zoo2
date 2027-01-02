import SwiftUI

enum UserStatusFormat {
    /// 「13:00 まで」。今日でなければ日付も付ける。
    static func until(_ date: Date, now: Date, calendar: Calendar = .autoupdatingCurrent) -> String {
        let time = calendar.isDate(date, inSameDayAs: now)
            ? date.formatted(.dateTime.hour().minute())
            : date.formatted(.dateTime.month().day().hour().minute())
        return "\(time) まで"
    }
}

/// 名前の横に置くステータスの絵文字。Unicode・カスタム・アカウントの絵文字を、リアクションと同じ部品で描く。
struct StatusEmojiView: View {
    let emoji: String
    let workspace: WorkspaceStore

    var body: some View {
        let glyph = ReactionGlyph(emoji: emoji, message: nil, workspace: workspace)
        glyph
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("ステータス：\(glyph.label)")
    }
}

/// 本人のステータス。プロフィールの行から開く。項目は絵文字・本文・解除期限に限る。
struct UserStatusEditor: View {
    let workspace: WorkspaceStore
    /// 開いた時点の本人のステータス（期限切れは `nil`）。保存が 409 で拒否されたら、サーバーの今の値に替える。
    @State private var current: UserStatus?
    /// `current` の版。保存の `base_rev` に送り、その後に別の端末などで変わっていたら、上書きせずに 409 を受け取る。
    @State private var baseRev: Int64?
    @State private var emoji: String
    @State private var text: String
    @State private var expiry: UserStatusExpiry
    @State private var custom: Date
    @State private var pickingEmoji = false
    @State private var saving: UserStatus?
    @State private var error: String?
    /// 保存が 409 で拒否されたときの、サーバーの今の本人のプロフィール。入力と並べて示し、確認してから保存し直してもらう。
    @State private var conflict: OwnProfile?
    @Environment(\.dismiss) private var dismiss

    init(workspace: WorkspaceStore, current: UserStatus?, baseRev: Int64?) {
        self.workspace = workspace
        _current = State(initialValue: current)
        _baseRev = State(initialValue: baseRev)
        let input = UserStatusInput(current)
        _emoji = State(initialValue: input.emoji)
        _text = State(initialValue: input.text)
        _expiry = State(initialValue: input.expiry)
        _custom = State(initialValue: Date.now.addingTimeInterval(60 * 60))
    }

    private var trimmedText: String { text.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var hasStatus: Bool { !emoji.isEmpty || !trimmedText.isEmpty }
    private var textLength: Int { trimmedText.unicodeScalars.count }
    private func options(now: Date) -> [UserStatusExpiry] {
        UserStatusExpiry.options(keep: current?.expiresAt, now: now)
    }

    /// 「現在の期限を維持」で維持する期限がまだ来ていないか。
    private func canKeep(now: Date) -> Bool { current?.expiresAt.map { $0 > now } == true }

    /// 編集中に期限が来たら表示を変える期限（維持する期限と、409 で示した今の値の期限）。
    /// 名簿の更新（別の端末が無期限で保存したなど）で共有タイマーの対象から外れても、開いている間はここで登録する。
    private var deadlines: [Date] { [current?.expiresAt, conflict?.status.expiresAt].compactMap { $0 } }

    /// 409 で受け取ったサーバーの今の値を、次の保存の基準にし、示す文言を返す。`request` は拒否された保存の値。
    /// 通常の編集なら入力（絵文字・本文・期限の選択）は残す。解除を送っていたときは、解除前の入力を残さず空にする
    /// （そのまま「保存」すると、解除する前の値を新しい版で保存し直してしまうため）。今の値も未設定なら、解除済みと示す。
    private func adopt(_ profile: OwnProfile, after request: UserStatus) -> String {
        if let input = UserStatusInput.afterConflict(request: request) {
            emoji = input.emoji
            text = input.text
            expiry = input.expiry
        } else if expiry == .keep, let date = current?.expiresAt {
            // 「現在の期限を維持」は開いた時点の期限を指していたので、その日時の指定に置き換えて、選んだ期限を変えない。
            custom = date
            expiry = .custom
        }
        current = profile.status(at: Date.now)
        baseRev = profile.rev
        let message = UserStatusSaveMessage.conflictText(request: request, server: current)
        conflict = message == UserStatusSaveMessage.alreadyCleared ? nil : profile
        return message
    }

    /// 409 の後に示したサーバーの今の値を、入力に写す（期限は「現在の期限を維持」）。
    /// 押した時点で期限を判定し、競合欄と同じく期限切れなら未設定として写す。
    private func useConflict(now: Date) {
        guard let conflict else { return }
        let status = conflict.status(at: now)
        current = status
        let input = UserStatusInput(status)
        emoji = input.emoji
        text = input.text
        expiry = input.expiry
        error = nil
        self.conflict = nil
    }

    private func expiresAt(now: Date) -> Date? {
        expiry.effective(keep: current?.expiresAt, now: now).date(now: now, current: current?.expiresAt, custom: custom)
    }

    private func draft(now: Date) -> UserStatus {
        hasStatus ? UserStatus(emoji: emoji, text: trimmedText, expiresAt: expiresAt(now: now)) : .empty
    }

    private func canSave(now: Date) -> Bool {
        guard saving == nil, UserStatus.isValid(text: trimmedText, emoji: emoji) else { return false }
        guard hasStatus, let date = expiresAt(now: now) else { return true }
        return date > now
    }

    var body: some View {
        // 共有タイマーが進める時刻を読み、登録した期限で描き直す。
        let now = max(Date.now, workspace.statusNow)
        NavigationStack {
            AppForm {
                Section {
                    HStack(spacing: AppDesign.spacing) {
                        Button { pickingEmoji = true } label: {
                            Group {
                                if emoji.isEmpty {
                                    Image(systemName: "face.smiling").font(.title2).foregroundStyle(.secondary)
                                } else {
                                    ReactionGlyph(emoji: emoji, message: nil, workspace: workspace)
                                }
                            }
                            .frame(width: 44, height: 44).contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(emoji.isEmpty ? "絵文字を選ぶ" : "絵文字を変更")
                        .accessibilityIdentifier("status-emoji")
                        TextField("ステータス", text: $text, prompt: Text("今何をしていますか？"))
                            .accessibilityIdentifier("status-text")
                        if !emoji.isEmpty {
                            Button("絵文字を外す", systemImage: "xmark.circle.fill") { emoji = "" }
                                .labelStyle(.iconOnly).buttonStyle(.plain).foregroundStyle(.secondary)
                                .accessibilityIdentifier("status-remove-emoji")
                        }
                    }
                    if textLength > UserStatus.maximumLength {
                        Text("\(textLength) / \(UserStatus.maximumLength)").font(.caption).foregroundStyle(.red)
                    }
                } header: { Text("ステータス") }
                Section {
                    Picker("ステータスの解除", selection: $expiry) {
                        ForEach(options(now: now), id: \.self) { option in
                            Text(option.label).tag(option)
                        }
                    }
                    .disabled(!hasStatus)
                    .accessibilityIdentifier("status-expiry")
                    if hasStatus, expiry == .custom {
                        DatePicker("日時", selection: $custom, in: now..., displayedComponents: [.date, .hourAndMinute])
                            .accessibilityIdentifier("status-expiry-custom")
                    }
                    if hasStatus, let date = expiresAt(now: now) {
                        Text(UserStatusFormat.until(date, now: now)).foregroundStyle(date > now ? Color.secondary : Color.red)
                    }
                } footer: {
                    Text("ステータスは zoo のメンバーと、読み取りを許可した App に表示されます。")
                }
                if let error {
                    Section { Text(error).foregroundStyle(.red).accessibilityIdentifier("status-error") }
                }
                if let conflict {
                    Section {
                        if let status = conflict.status(at: now) {
                            HStack(alignment: .top, spacing: AppDesign.spacing) {
                                if !status.emoji.isEmpty { StatusEmojiView(emoji: status.emoji, workspace: workspace) }
                                if !status.text.isEmpty {
                                    Text(status.text).accessibilityIdentifier("status-conflict-text")
                                }
                            }
                            if let date = status.expiresAt {
                                Label(UserStatusFormat.until(date, now: now), systemImage: "clock").foregroundStyle(.secondary)
                            }
                        } else {
                            Text("未設定").foregroundStyle(.secondary).accessibilityIdentifier("status-conflict-text")
                        }
                        Button("この内容を編集する") { useConflict(now: Date.now) }
                            .accessibilityIdentifier("status-conflict-use")
                    } header: {
                        Text("保存されている今のステータス")
                    } footer: {
                        Text(hasStatus ? "上の入力はそのまま残しています。確認してから保存してください。" : "確認してから保存してください。")
                    }
                }
                if current != nil, current?.expiresAt.map({ $0 > now }) != false {
                    Section {
                        Button("ステータスを解除", role: .destructive) { error = nil; saving = .empty }
                            .accessibilityIdentifier("status-clear")
                    }
                }
            }
            .disabled(saving != nil)
            .navigationTitle("ステータスを編集")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    AppCloseButton { dismiss() }.disabled(saving != nil)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("保存") {
                        let now = Date.now
                        guard canSave(now: now) else {
                            // 表示中に期限を過ぎた（「現在の期限を維持」や日時指定）ときは、選び直してもらう。
                            if saving == nil { error = UserStatusSaveMessage.pastExpiry }
                            return
                        }
                        error = nil
                        saving = draft(now: now)
                    }
                    .disabled(!canSave(now: now))
                    .accessibilityIdentifier("status-save")
                }
            }
            .interactiveDismissDisabled(saving != nil)
            // 維持する期限が来たら、選択肢から「現在の期限を維持」を外し、「30分後」にする。
            // 開いてから最初に描くまでに期限が来ていた場合も、最初の描画でそろえる（`initial`）。
            .onChange(of: canKeep(now: now), initial: true) { _, _ in
                expiry = expiry.effective(keep: current?.expiresAt, now: now)
            }
            .statusDeadlines(deadlines, workspace: workspace)
            .sheet(isPresented: $pickingEmoji) {
                ReactionPicker(workspace: workspace) { value in
                    emoji = value
                    pickingEmoji = false
                }
            }
            .task { await workspace.loadStatusEmojis() }
            .task(id: saving) {
                guard let request = saving else { return }
                workspace.ownProfileSaveStarted()
                // 応答を渡した後に終える（ほかの保存と重なっていれば、タイムゾーンは全部の応答の後に読み直す）。
                defer { workspace.ownProfileSaveEnded() }
                do {
                    let saved = try await workspace.client.updateStatus(request, baseRev: baseRev)
                    try Task.checkCancellation()
                    workspace.applyOwnStatus(saved)
                    dismiss()
                } catch {
                    guard !Task.isCancelled else { return }
                    // 入力は残し、そのまま再試行できるようにする。
                    if let conflict = error as? ProfileConflict {
                        // 保存されている版が、編集で読み込んだ版より新しかった。サーバーの今の値を使い、確認してもらう。
                        workspace.adoptOwnProfile(conflict.profile)
                        // 遅れて届いた 409 なら、その間に知った新しい版の値を示し、次の保存の版にする。
                        self.error = adopt(workspace.newestOwnProfile(after: conflict.profile), after: request)
                    } else {
                        if case ZooError.expiredSession = error { workspace.report(error) }
                        self.error = UserStatusSaveMessage.text(for: error)
                    }
                }
                saving = nil
            }
        }
    }
}

/// メンバーの詳細（アイコン・名前・ハンドル・ステータスの全文と期限・現地時刻）。名簿（共有ユーザー・全件名簿）にいる人のステータスは
/// 名簿の値をそのまま使う。名簿にないタイムゾーンのために、開いたときに `GET /api/users/{id}/profile` を 1 回読む
/// （`WorkspaceStore.loadMemberProfile`。同じ人の取得は共有し、閉じたら捨てる。本人は読まない）。名簿の初回の同期の後も共有ユーザーと
/// 全件名簿のどちらにもいない人（表示中に外れた人を含む）は、その応答のステータスも使う。
struct MemberStatusView: View {
    let person: Person
    let workspace: WorkspaceStore
    /// 開いたチャンネル（ゲストの在席の照会に使う）。
    var channelID: String? = nil
    @Environment(\.dismiss) private var dismiss

    /// 開いている間に名簿が更新されたら、その値を使う。
    private var current: Person { workspace.statusRow(person) }

    var body: some View {
        let member = current
        let now = workspace.statusNow
        NavigationStack {
            AppForm {
                Section {
                    HStack(spacing: 12) {
                        PresenceAvatar(person: member, workspace: workspace, channelID: channelID, dimension: 56)
                        VStack(alignment: .leading, spacing: 4) {
                            Text(member.name).font(.title2.bold())
                            Text("@\(member.user_name)").font(.subheadline).foregroundStyle(.secondary)
                        }
                    }
                    .padding(.vertical, 4)
                    .accessibilityElement(children: .combine)
                }
                Section("ステータス") {
                    MemberStatusSection(member: member, load: workspace.memberStatusLoad(person), now: now, workspace: workspace)
                }
                MemberLocalTimeSection(load: workspace.memberTimeZoneLoad(person)) {
                    Task { await workspace.loadMemberProfile(person, retry: true) }
                }
            }
            .navigationTitle("メンバー")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { AppCloseButton { dismiss() } } }
            .task { await workspace.loadStatusEmojis() }
            // 相手のプロフィールを 1 回読む（名簿にいる人はタイムゾーンだけを使う）。名簿の初回の同期の後も名簿にいない人
            // （共通のチャンネルを離れた人など）は、個別に取得した行にステータスがないので、その応答のステータスも使う。
            // 開いた後に名簿から外れた場合も読むよう、取得が要るかをキーにする（失敗後は「再読み込み」）。
            .task(id: workspace.memberNeedsProfile(person)) { await workspace.loadMemberProfile(person) }
            .onDisappear { workspace.forgetMemberProfile(id: person.id) }
        }
        .presentationDetents([.medium, .large])
        // 対象が名簿から外れても、表示している行（読んだ相手のプロフィールを含む）の期限で表示を消せるようにする。
        .statusExpiries([current], workspace: workspace)
    }
}

/// メンバーの詳細のステータス欄。名簿か相手のプロフィールで分かるまでは「未設定」と区別して、読み込み中か再読み込みを示す。
private struct MemberStatusSection: View {
    let member: Person
    let load: WorkspaceStore.MemberStatusLoad
    let now: Date
    let workspace: WorkspaceStore

    var body: some View {
        switch load {
        case .loading:
            ProgressView("読み込み中…")
        case .failed:
            Text("ステータスを読み込めませんでした。").foregroundStyle(.secondary)
            Button("再読み込み") { Task { await workspace.retryMemberStatus(member) } }
                .accessibilityIdentifier("member-status-retry")
        case .known:
            known
        }
    }

    @ViewBuilder private var known: some View {
        if let status = member.status(at: now) {
            HStack(alignment: .top, spacing: AppDesign.spacing) {
                if !status.emoji.isEmpty { StatusEmojiView(emoji: status.emoji, workspace: workspace) }
                if !status.text.isEmpty {
                    Text(status.text).textSelection(.enabled).accessibilityIdentifier("member-status-text")
                }
            }
            if let date = status.expiresAt {
                Label(UserStatusFormat.until(date, now: now), systemImage: "clock")
                    .foregroundStyle(.secondary)
            }
        } else {
            Text("未設定").foregroundStyle(.secondary)
        }
    }
}

/// 名簿の外から持つ行（メンバー一覧・メンバー詳細）を表示している間だけ、その期限を共有タイマーに登録する。
private struct StatusExpiryRegistration: ViewModifier {
    let rows: [Person]
    let workspace: WorkspaceStore
    @State private var key = UUID()

    func body(content: Content) -> some View {
        content
            .onAppear { workspace.showStatusRows(rows, id: key) }
            .onChange(of: rows) { _, rows in workspace.showStatusRows(rows, id: key) }
            .onDisappear { workspace.hideStatusRows(id: key) }
    }
}

/// 編集画面が持つ期限を、表示している間だけ共有タイマーに登録する。
private struct StatusDeadlineRegistration: ViewModifier {
    let deadlines: [Date]
    let workspace: WorkspaceStore
    @State private var key = UUID()

    func body(content: Content) -> some View {
        content
            .onAppear { workspace.showStatusDeadlines(deadlines, id: key) }
            .onChange(of: deadlines) { _, deadlines in workspace.showStatusDeadlines(deadlines, id: key) }
            .onDisappear { workspace.hideStatusDeadlines(id: key) }
    }
}

extension View {
    /// `deadlines` を、この画面を表示している間だけ共有タイマーに含める（名簿の行の期限ではないもの）。
    func statusDeadlines(_ deadlines: [Date], workspace: WorkspaceStore) -> some View {
        modifier(StatusDeadlineRegistration(deadlines: deadlines, workspace: workspace))
    }

    /// `rows` の期限を、この画面を表示している間だけ共有タイマーに含める。
    func statusExpiries(_ rows: [Person], workspace: WorkspaceStore) -> some View {
        modifier(StatusExpiryRegistration(rows: rows, workspace: workspace))
    }
}
