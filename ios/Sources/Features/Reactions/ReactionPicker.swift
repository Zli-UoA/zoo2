import SwiftUI

struct ReactionPicker: View {
    let workspace: WorkspaceStore
    let select: (String) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var search = ""
    @State private var category = Category.standard

    private enum Category: String, CaseIterable {
        case standard = "絵文字"
        case custom = "カスタム"
        case accounts = "アカウント"
        case kitchen = "Kitchen"
    }

    private static let standard = [
        ("👍", "いいね"), ("❤️", "ハート"), ("🎉", "お祝い"), ("👏", "拍手"), ("🙌", "やった"),
        ("😂", "笑い"), ("🙏", "ありがとう"), ("👀", "見ています"), ("😊", "笑顔"), ("🔥", "炎"),
        ("💯", "満点"), ("✨", "きらきら"), ("🤔", "考え中"), ("🚀", "ロケット"), ("✅", "確認"),
    ]

    private var query: String { search.trimmingCharacters(in: .whitespacesAndNewlines) }

    private var standard: [(String, String)] {
        guard !query.isEmpty || category == .standard else { return [] }
        var options = Self.standard.filter { query.isEmpty || $0.0 == query || $0.1.localizedCaseInsensitiveContains(query) }
        if options.isEmpty, query.count == 1, query.utf8.count <= 256,
           query.unicodeScalars.contains(where: { ($0.properties.isEmoji && !$0.isASCII) || $0.value == 0x20E3 }) {
            options.append((query, query))
        }
        return options
    }

    private var custom: [WorkspaceEmoji] {
        guard !query.isEmpty || category == .custom else { return [] }
        let name = query.trimmingCharacters(in: CharacterSet(charactersIn: ":"))
        return workspace.emojis.filter { emoji in
            name.isEmpty || ([emoji.name, emoji.category] + emoji.aliases).contains { $0.localizedCaseInsensitiveContains(name) }
        }
    }

    private var accounts: [EmojiAccount] {
        guard !query.isEmpty || category == .accounts else { return [] }
        let name = query.trimmingCharacters(in: CharacterSet(charactersIn: ":@"))
        return workspace.emojiAccounts.filter {
            name.isEmpty || $0.username.localizedCaseInsensitiveContains(name) || $0.display_name.localizedCaseInsensitiveContains(name)
        }
    }

    var body: some View {
        let standard = standard
        let custom = custom
        let accounts = accounts
        NavigationStack {
            VStack(spacing: 0) {
                if query.isEmpty || category == .kitchen {
                    Picker("スタンプの種類", selection: $category) {
                        ForEach(Category.allCases, id: \.self) { category in
                            Text(category.rawValue).tag(category)
                        }
                    }.pickerStyle(.segmented)
                        .accessibilityIdentifier("reaction-category")
                        .padding(.horizontal, AppDesign.horizontalInset).padding(.vertical, AppDesign.spacing)
                }
                if category == .kitchen {
                    KitchenPicker(search: $search, select: select)
                } else {
                    AppList {
                        if !standard.isEmpty {
                            Section("絵文字") {
                                LazyVGrid(columns: [GridItem(.adaptive(minimum: 44), spacing: 4)], spacing: 4) {
                                    ForEach(standard, id: \.0) { emoji, name in
                                        Button { select(emoji) } label: {
                                            Text(emoji).font(.title2)
                                                .frame(maxWidth: .infinity, minHeight: 44).contentShape(Rectangle())
                                        }
                                        .buttonStyle(.plain).accessibilityLabel(name)
                                        .accessibilityIdentifier("pick-reaction-\(emoji)")
                                    }
                                }
                            }
                        }
                        if !custom.isEmpty {
                            Section("ワークスペースのスタンプ") {
                                ForEach(custom) { emoji in
                                    Button { select(":\(emoji.name):") } label: {
                                        HStack(spacing: AppDesign.spacing) {
                                            CachedRemoteImage(url: emoji.imageURL, policy: .stored) { image in
                                                if let image { image.resizable().scaledToFit() }
                                                else { Image(systemName: "face.smiling").foregroundStyle(.secondary) }
                                            }
                                            .frame(width: 36, height: 32).accessibilityHidden(true)
                                            Text(":\(emoji.name):").foregroundStyle(.primary)
                                        }
                                        .frame(maxWidth: .infinity, alignment: .leading).contentShape(Rectangle())
                                    }
                                    .accessibilityIdentifier("pick-reaction-:\(emoji.name):")
                                }
                            }
                        }
                        if !accounts.isEmpty {
                            Section("アカウントのスタンプ") {
                                ForEach(accounts) { account in
                                    Button { select(":@\(account.username):") } label: {
                                        HStack(spacing: AppDesign.spacing) {
                                            AccountStamp(account: account, username: account.username, size: 32)
                                            VStack(alignment: .leading, spacing: 2) {
                                                if !account.display_name.isEmpty { Text(account.display_name).foregroundStyle(.primary) }
                                                Text("@\(account.username)").font(.caption).foregroundStyle(.secondary)
                                            }
                                        }
                                        .frame(maxWidth: .infinity, alignment: .leading).contentShape(Rectangle())
                                    }
                                    .accessibilityIdentifier("pick-reaction-:@\(account.username):")
                                }
                            }
                        }
                        if let error = workspace.emojiError, category == .custom || !query.isEmpty {
                            Section {
                                Text(error).font(.callout)
                                Button("スタンプ一覧を再読み込み") { Task { await workspace.loadEmojis() } }
                            }
                        }
                        if let error = workspace.emojiAccountError, category == .accounts || !query.isEmpty {
                            Section {
                                Text(error).font(.callout)
                                Button("アカウント一覧を再読み込み") { Task { await workspace.loadEmojiAccounts() } }
                            }
                        }
                        if standard.isEmpty && custom.isEmpty && accounts.isEmpty {
                            if !query.isEmpty { ContentUnavailableView.search(text: query) }
                            else if category == .custom, workspace.emojiError == nil {
                                Text("ワークスペースのスタンプはありません。").foregroundStyle(.secondary)
                            } else if category == .accounts, workspace.emojiAccountError == nil {
                                Text("アカウントのスタンプはありません。").foregroundStyle(.secondary)
                            }
                        }
                    }
                }
            }
            .navigationTitle("スタンプを追加").navigationBarTitleDisplayMode(.inline)
            .appSearch(text: $search, prompt: "絵文字を入力、または名前で検索", identifier: "reaction")
            .toolbar { ToolbarItem(placement: .cancellationAction) { AppCloseButton { dismiss() } } }
            .onChange(of: category) { old, new in
                if old == .kitchen || new == .kitchen { search = "" }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
    }
}

private struct KitchenPicker: View {
    @Binding var search: String
    let select: (String) -> Void
    @State private var catalog: ReactionEmoji.KitchenCatalog?
    @State private var loaded = false
    @State private var first: ReactionEmoji.KitchenChoice?
    @State private var choices: [ReactionEmoji.KitchenChoice] = []
    @State private var combination: ReactionEmoji.KitchenChoice?

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: AppDesign.spacing) {
                if let first {
                    Button {
                        self.first = nil
                        combination = nil
                        choices = catalog?.components ?? []
                        search = ""
                    } label: {
                        Label("\(first.emoji) 組み合わせを選ぶ", systemImage: "chevron.backward")
                    }
                    .accessibilityLabel("\(first.emoji) 最初の絵文字を選び直す")
                    .accessibilityIdentifier("kitchen-reset")
                    .frame(minHeight: AppDesign.minimumControlSize)
                } else {
                    Text("最初の絵文字を選ぶ").foregroundStyle(.secondary)
                }
                Text("合成画像はGoogleから読み込みます。").font(.footnote).foregroundStyle(.secondary)
                if let combination {
                    CachedRemoteImage(url: combination.imageURL, policy: .stored) { image in
                        if let image { image.resizable().scaledToFit() }
                        else { Text(combination.emoji).font(.largeTitle).minimumScaleFactor(0.5).lineLimit(1) }
                    }
                    .frame(maxWidth: .infinity).frame(height: 128)
                    .accessibilityLabel(combination.name)
                    .accessibilityIdentifier("kitchen-combination-preview")
                    Button("この組み合わせを使う") { select(combination.id) }
                        .buttonStyle(.borderedProminent)
                        .accessibilityIdentifier("use-kitchen-combination")
                    Button("組み合わせを選び直す") { self.combination = nil }
                        .accessibilityIdentifier("kitchen-change-combination")
                } else if let catalog {
                    let filtered = choices.filter { $0.matches(search) }
                    if filtered.isEmpty {
                        ContentUnavailableView.search(text: search)
                    } else {
                        LazyVGrid(columns: [GridItem(.adaptive(minimum: 44), spacing: 4)], spacing: 4) {
                            ForEach(filtered) { choice in
                                Button {
                                    if first == nil {
                                        first = choice
                                        choices = catalog.choices(combining: choice)
                                    } else { combination = choice }
                                    search = ""
                                } label: {
                                    Text(choice.emoji).font(.title2).lineLimit(1).minimumScaleFactor(0.5)
                                    .frame(maxWidth: .infinity, minHeight: 44).contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                                .accessibilityLabel(choice.name)
                                .accessibilityIdentifier("pick-kitchen-\(choice.id)")
                            }
                        }
                    }
                } else if loaded {
                    Text("Emoji Kitchenの一覧を読み込めませんでした。").foregroundStyle(.secondary)
                } else {
                    ProgressView("絵文字を読み込み中…")
                }
            }
            .padding(.horizontal, AppDesign.horizontalInset).padding(.vertical, AppDesign.spacing)
        }
        .id(combination?.id ?? first?.id)
        .scrollDismissesKeyboard(.interactively)
        .background(AppDesign.background)
        .onChange(of: search) { _, query in
            if !query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { combination = nil }
        }
        .task {
            guard catalog == nil else { return }
            let catalog = await ReactionEmoji.kitchenCatalog()
            guard !Task.isCancelled else { return }
            self.catalog = catalog
            choices = catalog?.components ?? []
            loaded = true
        }
    }
}
