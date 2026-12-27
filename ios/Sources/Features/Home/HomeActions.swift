import SwiftUI

/// 投稿画面を開く理由。
enum HomeComposerTarget: Identifiable {
    case new
    case reply(HomePost)
    case edit(HomePost)

    var id: String {
        switch self {
        case .new: "new"
        case .reply(let post): "reply:\(post.id)"
        case .edit(let post): "edit:\(post.id)"
        }
    }
}

/// 公開範囲と連合の既定値。Web と同じくアカウントごとに端末へ控える。
enum HomeComposeDefaults {
    static let characterLimit = 1000
    /// 既存の投稿の編集。チャンネルから投稿した長い本文も直せるよう、サーバー・Web と同じ上限にする。
    static let editCharacterLimit = 40_000

    static func key(server: String, userID: String) -> String { "zoo.home.compose|\(server)|\(userID)" }

    static func load(server: String, userID: String, defaults: UserDefaults = .standard) -> (HomeVisibility, Bool) {
        let values = defaults.dictionary(forKey: key(server: server, userID: userID)) ?? [:]
        // `local` は返信だけに使うので、新しい投稿の既定値にはしない。
        let visibility = (values["visibility"] as? String).flatMap(HomeVisibility.init(rawValue:))
            .flatMap { HomeVisibility.selectable.contains($0) ? $0 : nil } ?? .unlisted
        return (visibility, values["apub"] as? Bool ?? true)
    }

    static func save(_ visibility: HomeVisibility, apub: Bool, server: String, userID: String,
                     defaults: UserDefaults = .standard) {
        defaults.set(["visibility": visibility.rawValue, "apub": apub], forKey: key(server: server, userID: userID))
    }
}

/// 投稿・返信・編集の画面。
struct HomeComposerView: View {
    let workspace: WorkspaceStore
    let store: HomeStore
    let target: HomeComposerTarget
    @Environment(\.dismiss) private var dismiss
    @State private var content = ""
    @State private var visibility = HomeVisibility.unlisted
    @State private var apub = true
    @State private var federation: Bool?
    @State private var federationFailed = false
    @State private var sending = false
    @State private var failed = false
    @FocusState private var focused: Bool

    private var server: String { workspace.client.serverURL }
    private var parent: HomePost? {
        if case .reply(let post) = target { return post }
        return nil
    }
    private var editing: HomePost? {
        if case .edit(let post) = target { return post }
        return nil
    }
    private var trimmed: String { content.trimmingCharacters(in: .whitespacesAndNewlines) }
    /// Web と同じく、文字数は Unicode のコードポイントで数える。
    private var length: Int { content.unicodeScalars.count }
    private var limit: Int { editing != nil ? HomeComposeDefaults.editCharacterLimit : HomeComposeDefaults.characterLimit }
    /// 新しい投稿は、サーバーで連合が有効かを確かめてから送る（確かめる前に送ると、連合しない投稿になる）。
    /// ローカルの投稿への返信は連合しないので、確かめるのを待たない。
    private var canSend: Bool {
        !sending && !trimmed.isEmpty && length <= limit && (editing != nil || federation != nil || replyingToLocal)
    }
    /// ローカルの投稿への返信。公開範囲はローカルに固定し、連合しない（Android と同じ）。
    private var replyingToLocal: Bool { parent?.visibility == "local" }
    /// 連合しない投稿への返信は連合しない（Web と同じ）。
    private var canFederate: Bool { federation == true && parent?.apub != false && !replyingToLocal }

    var body: some View {
        NavigationStack {
            Form {
                if let parent {
                    Section("返信先") {
                        Text("\(parent.name)  \(parent.account)").font(.subheadline.weight(.semibold))
                        Text(HomePost.body(parent.content, quote: parent.quote)).lineLimit(3).foregroundStyle(.secondary)
                    }
                }
                Section {
                    TextField(parent == nil ? "いまどうしてる？" : "返信を書く", text: $content, axis: .vertical)
                        .lineLimit(5...12)
                        .focused($focused)
                        .disabled(sending)
                        .accessibilityIdentifier("home-composer-text")
                } footer: {
                    HStack {
                        if failed {
                            Text(editing != nil ? "保存できませんでした。もう一度お試しください。"
                                 : "投稿できませんでした。下書きは残っています。もう一度お試しください。").foregroundStyle(.red)
                        }
                        Spacer()
                        Text("\(length) / \(limit)")
                            .monospacedDigit()
                            .foregroundStyle(length > limit ? .red : .secondary)
                    }
                }
                if editing == nil {
                    Section {
                        if replyingToLocal {
                            LabeledContent("公開範囲") {
                                Label(HomeVisibility.local.title, systemImage: HomeVisibility.local.symbol)
                            }
                            .accessibilityIdentifier("home-composer-local-reply")
                        } else {
                            Picker("公開範囲", selection: $visibility) {
                                ForEach(HomeVisibility.selectable) { value in
                                    Label(value.title, systemImage: value.symbol).tag(value)
                                        .selectionDisabled(value.unavailable(replyingTo: parent))
                                }
                            }
                            // 送っている間は変えさせない（送った値と、既定値として残す値をそろえる）。
                            .disabled(sending)
                        }
                        Toggle("ActivityPub で連合する", isOn: Binding(get: { apub && canFederate }, set: { apub = $0 }))
                            .disabled(!canFederate || sending)
                    } footer: {
                        // ローカルの投稿への返信は連合しないので、連合の確認の失敗は出さない。
                        if replyingToLocal {
                            Text("ローカルの投稿への返信は、返信先と同じくローカルで送り、連合しません。")
                        } else if federationFailed {
                            VStack(alignment: .leading, spacing: 4) {
                                Text("連合の設定を確認できませんでした。").foregroundStyle(.red)
                                Button("もう一度確認する") { Task { await loadFederation() } }
                                    .accessibilityIdentifier("home-composer-federation-retry")
                            }
                        } else if federation == nil {
                            Text("連合の設定を確認しています…")
                        } else if federation == false {
                            Text("このサーバーでは ActivityPub が無効です。投稿は Zoo の中だけに表示されます。")
                        } else if !(apub && canFederate) {
                            Text("連合しない投稿は、Zoo の中だけに表示されます。")
                        }
                    }
                }
            }
            .navigationTitle(editing != nil ? "投稿を編集" : parent != nil ? "返信" : "投稿")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("キャンセル") { dismiss() }
                        .disabled(sending)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(editing != nil ? "保存" : "投稿") { Task { await send() } }
                        .disabled(!canSend)
                        .accessibilityIdentifier("home-composer-send")
                }
            }
            .interactiveDismissDisabled(sending || !trimmed.isEmpty)
        }
        .task { await prepare() }
    }

    private func prepare() async {
        focused = true
        if let editing {
            content = editing.content
            return
        }
        let saved = HomeComposeDefaults.load(server: server, userID: workspace.user.id)
        visibility = parent.map { HomeVisibility.forReply(saved.0, parent: $0.visibility, channelLinked: $0.channel_id != nil) } ?? saved.0
        apub = saved.1
        await loadFederation()
    }

    private func loadFederation() async {
        federationFailed = false
        let value = await workspace.homeFederationEnabled()
        federation = value
        federationFailed = value == nil
    }

    private func send() async {
        guard canSend else { return }
        sending = true
        failed = false
        defer { sending = false }
        if let editing {
            if await store.edit(editing, content: content) { dismiss() } else { failed = true }
            return
        }
        // 送り始めた時点の値で投稿し、実際に送った値を既定値として残す（Web の HomeComposer と同じ）。
        let chosen = visibility
        let federated = apub && canFederate
        do {
            try await workspace.client.createHomePost(HomeDraft(content: content, visibility: chosen,
                                                                apub: federated, inReplyTo: parent?.id))
        } catch {
            if case ZooError.expiredSession = error { workspace.onExpiredSession?() }
            failed = true
            return
        }
        // ローカルの投稿への返信で決まった値は、新しい投稿の既定値とは分ける。
        if !replyingToLocal {
            HomeComposeDefaults.save(chosen, apub: federated, server: server, userID: workspace.user.id)
        }
        dismiss()
        await store.posted()
    }
}

/// ユーザー（Zoo の利用者と連合先のアカウント）を探す。
struct HomeUserSearchView: View {
    let workspace: WorkspaceStore
    let select: (String) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var query = ""
    /// 確定したときの入力（空白も含めてそのまま）と、確定の回数（同じ指定のまま確定し直したら、もう一度探す）。
    @State private var submitted: String?
    @State private var submission = 0
    @State private var results: [HomeAccount] = []
    @State private var loading = false
    @State private var failed = false
    /// 探し終えた語。入力の直後（待っている間）に「一致なし」を出さないために使う。
    @State private var searched: String?

    var body: some View {
        NavigationStack {
            List(results) { account in
                Button { select(account.id) } label: {
                    HStack(spacing: 10) {
                        AvatarView(name: account.name,
                                   url: account.avatarURL(server: workspace.client.serverURL,
                                                          localAvatar: account.remote ? nil : workspace.people[account.id]?.avatarURL))
                        VStack(alignment: .leading, spacing: 2) {
                            HomeDisplayName(name: account.name, emojis: account.emojis, server: workspace.client.serverURL)
                                .font(.body.weight(.semibold))
                            Text(account.account).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                        }
                    }
                }
                .foregroundStyle(.primary)
            }
            .overlay {
                if loading {
                    ProgressView()
                } else if failed {
                    ContentUnavailableView {
                        Label("検索できませんでした", systemImage: "exclamationmark.circle")
                    } description: {
                        Text("もう一度お試しください。")
                    } actions: {
                        Button("再試行") {
                            if HomeUserSearchView.isRemote(query) { submitted = query }
                            submission += 1
                        }
                    }
                } else if results.isEmpty, HomeUserSearchView.isRemote(query), submitted != query {
                    ContentUnavailableView("連合先のアカウント", systemImage: "globe",
                                           description: Text("入力を確定すると探します。"))
                } else if results.isEmpty, searched == HomeUserSearchView.normalized(query), searched?.isEmpty == false {
                    ContentUnavailableView.search(text: query)
                }
            }
            .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always),
                        prompt: "名前・@user@example.com")
            // URL やアカウントの指定を、文頭の大文字化や自動修正で書き換えない。
            .textInputAutocapitalization(.never)
            .autocorrectionDisabled()
            .navigationTitle("ユーザーを検索")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("閉じる") { dismiss() } }
            }
            // 連合先（`@user@host`・URL）はサーバーが外部へ問い合わせるので、確定したときだけ探す（Web と同じ）。
            .onSubmit(of: .search) {
                submitted = query
                submission += 1
            }
            .onChange(of: query) { _, _ in submitted = nil }
            .task(id: SearchKey(query: query, submitted: submitted, submission: submission)) { await search() }
        }
    }

    /// 連合先のアカウントの指定（`@user@host`・`user@host`・URL）。
    static func isRemote(_ query: String) -> Bool {
        let text = normalized(query)
        return text.hasPrefix("https://") || text.hasPrefix("http://") || text.dropFirst().contains("@")
    }

    /// 送る語。前後の空白を除き、URL のスキーム（`HTTPS://` など）は小文字にする（サーバーは小文字で連合先を判定する）。
    static func normalized(_ query: String) -> String {
        let text = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let range = text.range(of: "://") else { return text }
        let scheme = text[..<range.lowerBound].lowercased()
        guard scheme == "https" || scheme == "http" else { return text }
        return scheme + text[range.lowerBound...]
    }

    private struct SearchKey: Equatable {
        let query: String
        let submitted: String?
        let submission: Int
    }

    private func search() async {
        let remote = Self.isRemote(query)
        let text = Self.normalized(query)
        failed = false
        // 連合先は、いまの入力を確定するまで探さない（書き換えたら前の結果も消す）。
        guard !text.isEmpty, !remote || submitted == query else {
            results = []
            loading = false
            searched = nil
            return
        }
        if !remote {
            // 入力のたびに送らず、止まってから 1 回だけ探す。
            try? await Task.sleep(for: .milliseconds(350))
            guard !Task.isCancelled else { return }
        }
        loading = true
        defer { if !Task.isCancelled { loading = false } }
        do {
            let found = try await workspace.client.searchHomeAccounts(text)
            guard !Task.isCancelled else { return }
            results = found
            searched = text
        } catch {
            guard !Task.isCancelled else { return }
            if case ZooError.expiredSession = error { workspace.onExpiredSession?() }
            results = []
            searched = text
            failed = true
        }
    }
}

/// 投稿者のページの見出しの状態。引っ張って更新とライブ通知でも取り直す。
@Observable @MainActor
final class HomeProfileModel {
    /// ライブ通知での取り直しの最短間隔。通知が続いても、この間隔で 1 回にまとめる。
    static let liveInterval: Duration = .seconds(30)

    let actor: String
    @ObservationIgnored private weak var workspace: WorkspaceStore?
    private(set) var account: HomeAccount?
    private(set) var failed = false
    private(set) var pending = false
    /// 取得中か。取り直しが終わるまで、古いフォロー状態のボタンを押させない。
    private(set) var loading = false
    /// 取得を続ける処理。取得中に頼まれたら、終わってからもう 1 回だけ取る。
    @ObservationIgnored private var loader: Task<Void, Never>?
    @ObservationIgnored private var loaderID = UUID()
    @ObservationIgnored private var requested = 0
    @ObservationIgnored private var completed = 0
    @ObservationIgnored private var lastLoad: ContinuousClock.Instant?
    @ObservationIgnored private var scheduled: Task<Void, Never>?
    @ObservationIgnored private var scheduleID = UUID()
    /// 見えない間に取り直しが要る状態になった（他の画面でのフォロー・解除、取得の中断）。見えたらすぐ取り直す。
    @ObservationIgnored private var stale = false
    /// 非表示で取り消した、ライブ通知の取り直しの予約。戻ったときに残り時間で予約し直す。
    @ObservationIgnored private var livePending = false
    /// この画面のフォロー・解除で進めた `homeViewRevision`。フォローのあとに取り直し済みなので、重ねて取らない。
    @ObservationIgnored var ownRevision: Int?

    init(actor: String, workspace: WorkspaceStore) {
        self.actor = actor
        self.workspace = workspace
    }

    /// 頼んだ時点より後に始めた取得が終わるまで待つ。取得中に頼まれた分は、終わってから 1 回にまとめて取る
    /// （フォローの直後に、操作より前に送った取得の応答で済ませない）。
    func load() async {
        guard !actor.isEmpty else { return }
        requested += 1
        let target = requested
        if loader == nil {
            let id = UUID()
            loaderID = id
            loading = true
            loader = Task { [weak self] in await self?.drain(id) }
        }
        while completed < target, let loader { await loader.value }
    }

    /// 見出しが見えているか。見えない間は取得を始めない。
    private(set) var active = false
    @ObservationIgnored private var activation = UUID()

    /// 画面が見えたとき。まだ取れていない・失敗した・取り直しが要る印があるか、前の取得から間隔が空いていれば取り直す。
    @discardableResult
    func resumed() async -> UUID {
        active = true
        let token = UUID()
        activation = token
        if account != nil, !failed, !stale, let lastLoad, ContinuousClock.now - lastLoad < Self.liveInterval {
            if livePending { liveNotified() }
            return token
        }
        // 取得中に画面から外れたら（呼び出し元のタスクが取り消されたら）、取得もすぐ止める。
        await withTaskCancellationHandler {
            await load()
        } onCancel: {
            Task { @MainActor [weak self] in self?.stop(ifStill: token) }
        }
        return token
    }

    /// `resumed()` が返した印のときだけ止める（見え直したあとに、前の表示の終わりで止めない）。
    func stop(ifStill token: UUID) {
        if activation == token { stop() }
    }

    /// 見えない間にフォローが変わったとき。通信せず、見えたときに取り直す印だけ付ける。
    func markStale() {
        stale = true
    }

    /// `stop()` で切り離された処理は、要求を済んだ扱いにせず、`loader` にも触れない。
    private func drain(_ id: UUID) async {
        while completed < requested, loaderID == id {
            let round = requested
            stale = false
            await fetch(id)
            guard !Task.isCancelled, loaderID == id else { return }
            completed = round
        }
        if loaderID == id {
            loader = nil
            loading = false
        }
    }

    /// `stop()` で切り離された取得の応答は、新しい状態を上書きしないよう捨てる。
    private func fetch(_ id: UUID) async {
        guard let workspace else { return }
        lastLoad = .now
        // 予約したライブ通知の取り直しは、この取得で済む（通知はこの取得より前に届いている）。
        livePending = false
        scheduled?.cancel()
        scheduled = nil
        scheduleID = UUID()
        do {
            let fetched = try await workspace.client.homeAccount(actor: actor)
            guard !Task.isCancelled, loaderID == id else { return }
            account = fetched
            failed = false
        } catch {
            guard !Task.isCancelled, loaderID == id else { return }
            if case ZooError.expiredSession = error { workspace.onExpiredSession?() }
            failed = true
        }
    }

    /// ライブ通知を受けたとき。前の取得から `liveInterval` 経つまで待ってから 1 回取り直す。
    func liveNotified() {
        guard !actor.isEmpty, active, scheduled == nil else { return }
        let wait: Duration = if let lastLoad { max(.zero, Self.liveInterval - (ContinuousClock.now - lastLoad)) } else { .zero }
        let id = UUID()
        scheduleID = id
        scheduled = Task { [weak self] in
            do { try await Task.sleep(for: wait) } catch { return }
            guard let self, self.scheduleID == id else { return }
            // 待ち終えたら次の通知を受け付ける（取得中の通知は、取得のあとの 1 回にまとまる）。
            self.scheduled = nil
            await self.load()
        }
    }

    /// 画面が見えなくなったら、予約した取り直しをやめる。
    func stop() {
        active = false
        if scheduled != nil { livePending = true }
        scheduled?.cancel()
        scheduled = nil
        scheduleID = UUID()
        // 進行中の取得も止めて切り離す（中断した分は、次に見えたときに取り直す）。
        if let loader {
            loader.cancel()
            self.loader = nil
            loading = false
            loaderID = UUID()
            stale = true
        }
    }

    func follow(remove: Bool) async -> Bool {
        guard let workspace, !pending else { return false }
        pending = true
        defer { pending = false }
        do {
            try await workspace.client.setHomeFollow(actor: account?.id ?? actor, remove: remove)
            // 送っている間に見えなくなったら、取り直しは戻ったときにする。
            if active { await load() } else { markStale() }
            return true
        } catch {
            if case ZooError.expiredSession = error { workspace.onExpiredSession?() }
            failed = true
            return false
        }
    }
}

/// 投稿者のページの見出し。プロフィールとフォローの操作。
struct HomeProfileHeader: View {
    let actor: String
    let workspace: WorkspaceStore
    let model: HomeProfileModel
    let isActive: Bool
    /// フォロー・解除のあと。見られる投稿が変わるので、一覧を確かめ直す。
    var followChanged: () async -> Void = {}
    @State private var renderState = MessageRenderState()

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            if let account = model.account {
                HStack(spacing: 12) {
                    AvatarView(name: account.name,
                               url: account.avatarURL(server: workspace.client.serverURL,
                                                      localAvatar: account.remote ? nil : workspace.people[account.id]?.avatarURL),
                               dimension: 56)
                    VStack(alignment: .leading, spacing: 2) {
                        HomeDisplayName(name: account.name, emojis: account.emojis, server: workspace.client.serverURL)
                            .font(.title3.weight(.semibold))
                        Text(account.account).font(.subheadline).foregroundStyle(.secondary).lineLimit(1)
                            .textSelection(.enabled)
                            .accessibilityIdentifier("remote-profile-handle")
                    }
                    Spacer(minLength: 0)
                }
                // 自己紹介のカスタム絵文字とメンションも表示する。ホスト省略のメンションは投稿者のサーバーで解決する。
                if let summary = account.summary?.trimmingCharacters(in: .whitespacesAndNewlines), !summary.isEmpty {
                    MessageContentView(message: HomePost.message(id: account.id, content: summary, emojis: account.emojis,
                                                                 createdAt: "", channelID: nil),
                                       workspace: workspace, renderState: renderState, isVisible: isActive,
                                       showsLinkPreviews: false, remoteHost: account.remoteHost)
                        .font(.subheadline)
                }
                // フォローできるのは連合先のアカウントだけ（Web・Android と同じ）。
                if account.remote {
                    followButton(account)
                }
            } else if model.failed {
                Label("操作または設定の取得に失敗しました。もう一度お試しください。", systemImage: "exclamationmark.circle")
                    .font(.subheadline).foregroundStyle(.secondary)
                Button("再読み込み") { Task { await model.load() } }
            } else {
                ProgressView().frame(maxWidth: .infinity)
            }
            if model.failed, model.account != nil {
                // 取り直せるまで、古いフォローの状態のままボタンを押させない。
                HStack(spacing: 8) {
                    Text("操作または設定の取得に失敗しました。もう一度お試しください。").font(.caption).foregroundStyle(.red)
                    Button("再読み込み") { Task { await model.load() } }.font(.caption)
                }
            }
        }
        .padding(AppDesign.horizontalInset)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(AppDesign.surface)
        // 他の画面でのフォロー・解除のあとは、すぐ取り直す（古い状態のままボタンを押させない）。
        .onChange(of: workspace.homeViewRevision) { _, revision in
            guard revision != model.ownRevision else { return }
            if model.active { Task { await model.load() } } else { model.markStale() }
        }
        // 見えている間だけ取る（初回も含む）。別のタブや裏・ほかの画面から戻ったら、必要なら取り直す。
        // 見えなくなる（`isActive` が変わる・画面から外れる）とタスクが取り消され、予約と取得を止める。
        .task(id: isActive) {
            guard isActive else {
                model.stop()
                return
            }
            let token = await model.resumed()
            while !Task.isCancelled { try? await Task.sleep(for: .seconds(3600)) }
            model.stop(ifStill: token)
        }
    }

    @ViewBuilder private func followButton(_ account: HomeAccount) -> some View {
        let title = switch account.following {
        case .some(true): "フォロー中"
        case .some(false): "承認待ち"
        case .none: "フォロー"
        }
        if account.following == nil {
            Button(title) { Task { await follow(remove: false) } }
                .buttonStyle(.borderedProminent)
                .disabled(model.pending || model.loading || model.failed)
                .accessibilityIdentifier("home-follow")
        } else {
            Button(title) { Task { await follow(remove: true) } }
                .buttonStyle(.bordered)
                .disabled(model.pending || model.loading || model.failed)
                .accessibilityHint(account.following == true ? "フォローを解除します" : "フォローの申請を取り消します")
                .accessibilityIdentifier("home-follow")
        }
    }

    private func follow(remove: Bool) async {
        if await model.follow(remove: remove) { await followChanged() }
    }
}
