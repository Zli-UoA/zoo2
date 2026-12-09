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
        var options = EmojiSearchRank.filtered(Self.standard, query: query, names: { [$0.1, $0.0] })
        if options.isEmpty, query.count == 1, query.utf8.count <= 256,
           query.unicodeScalars.contains(where: { ($0.properties.isEmoji && !$0.isASCII) || $0.value == 0x20E3 }) {
            options.append((query, query))
        }
        return options
    }

    /// 2回以上使った絵文字を回数の多い順に。標準（Unicode）は標準タブ、スタンプはカスタムタブに出す。
    private var frequentStandard: [String] {
        guard query.isEmpty, category == .standard else { return [] }
        return Array(workspace.recentEmojis.frequent().filter { !$0.hasPrefix(":") }.prefix(Self.frequentLimit))
    }

    private var frequentCustom: [WorkspaceEmoji] {
        guard query.isEmpty, category == .custom else { return [] }
        let byName = Dictionary(workspace.emojis.map { ($0.name, $0) }, uniquingKeysWith: { first, _ in first })
        return Array(workspace.recentEmojis.frequent().compactMap { value -> WorkspaceEmoji? in
            guard value.hasPrefix(":"), value.hasSuffix(":"), !value.hasPrefix(":@") else { return nil }
            return byName[String(value.dropFirst().dropLast())]
        }.prefix(Self.frequentLimit))
    }

    private static let frequentLimit = 8

    private var custom: [WorkspaceEmoji] {
        guard !query.isEmpty || category == .custom else { return [] }
        let name = query.trimmingCharacters(in: CharacterSet(charactersIn: ":"))
        return EmojiSearchRank.filtered(workspace.emojis, query: name, names: { [$0.name] }, keywords: { [$0.category] + $0.aliases })
    }

    private var accounts: [EmojiAccount] {
        guard !query.isEmpty || category == .accounts else { return [] }
        let name = query.trimmingCharacters(in: CharacterSet(charactersIn: ":@"))
        return EmojiSearchRank.filtered(workspace.emojiAccounts, query: name, names: { [$0.username, $0.display_name] })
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
                    KitchenPicker(select: select)
                } else {
                    AppList {
                        if !frequentStandard.isEmpty {
                            Section("よく使う絵文字") {
                                LazyVGrid(columns: [GridItem(.adaptive(minimum: 44), spacing: 4)], spacing: 4) {
                                    ForEach(frequentStandard, id: \.self) { emoji in
                                        Button { select(emoji) } label: {
                                            Text(emoji).font(.title2)
                                                .frame(maxWidth: .infinity, minHeight: 44).contentShape(Rectangle())
                                        }
                                        .buttonStyle(.plain).accessibilityLabel(emoji)
                                        .accessibilityIdentifier("frequent-reaction-\(emoji)")
                                    }
                                }
                            }
                        }
                        if !frequentCustom.isEmpty {
                            Section("よく使う絵文字") {
                                ForEach(frequentCustom) { emoji in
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
                                    .accessibilityIdentifier("frequent-reaction-:\(emoji.name):")
                                }
                            }
                        }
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
                                Button("スタンプ一覧を再読み込み") { Task { await workspace.loadEmojis(force: true) } }
                            }
                        }
                        if workspace.emojiError == nil, category == .custom {
                            Section {
                                Button("スタンプ一覧を更新") { Task { await workspace.loadEmojis(force: true) } }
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
                    .appSearch(text: $search, prompt: "絵文字を入力、または名前で検索", identifier: "reaction")
                }
            }
            .navigationTitle("スタンプを追加").navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { AppCloseButton { dismiss() } } }
            .onChange(of: category) { old, new in
                if old == .kitchen || new == .kitchen { search = "" }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
    }
}

extension ReactionEmoji.KitchenCatalog {
    private static func glyph(_ choice: ReactionEmoji.KitchenChoice) -> String {
        choice.emoji.replacingOccurrences(of: "\u{FE0F}", with: "")
    }

    /// 2つの素材から作る合成画像のURL。未配信の組み合わせは nil。
    func previewURL(_ first: ReactionEmoji.KitchenChoice, _ second: ReactionEmoji.KitchenChoice) -> URL? {
        imageURL(left: Self.glyph(first), right: Self.glyph(second))
    }

    /// 本文挿入・リアクションに使う正規化済みの識別値（`kitchen:a_b`）。
    func value(_ first: ReactionEmoji.KitchenChoice, _ second: ReactionEmoji.KitchenChoice) -> String {
        ReactionEmoji.key("kitchen:\(first.id)_\(second.id)")
    }
}

private struct KitchenPreviewLoaded: PreferenceKey {
    static let defaultValue = false
    static func reduce(value: inout Bool, nextValue: () -> Bool) { value = value || nextValue() }
}

private struct KitchenPicker: View {
    let select: (String) -> Void
    @State private var catalog: ReactionEmoji.KitchenCatalog?
    @State private var loaded = false
    @State private var first: ReactionEmoji.KitchenChoice?
    @State private var second: ReactionEmoji.KitchenChoice?
    @State private var choosing: Slot?
    @State private var previewLoaded = false

    private enum Slot: String, Identifiable {
        case first, second
        var id: String { rawValue }
        var title: String { self == .first ? "1つ目の絵文字" : "2つ目の絵文字" }
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: AppDesign.spacing) {
                if let catalog {
                    HStack(alignment: .top, spacing: AppDesign.spacing) {
                        field(.first, choice: first)
                        field(.second, choice: second)
                    }
                    preview(catalog)
                    Button {
                        if let first, let second { select(catalog.value(first, second)) }
                    } label: {
                        Text("この組み合わせを追加").frame(maxWidth: .infinity, minHeight: AppDesign.minimumControlSize)
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(AppDesign.primary).foregroundStyle(AppDesign.primaryForeground)
                    .disabled(!previewLoaded)
                    .accessibilityIdentifier("kitchen-add")
                } else if loaded {
                    Text("Emoji Kitchenの一覧を読み込めませんでした。").foregroundStyle(.red)
                    Button("再読み込み") { Task { await load() } }
                        .accessibilityIdentifier("kitchen-retry")
                } else {
                    ProgressView("絵文字を読み込み中…")
                }
                Text("Emoji Kitchenの画像はGoogleから読み込みます。").font(.footnote).foregroundStyle(.secondary)
            }
            .padding(.horizontal, AppDesign.horizontalInset).padding(.vertical, AppDesign.spacing)
        }
        .background(AppDesign.background)
        .task { await load() }
        .sheet(item: $choosing) { slot in
            if let catalog {
                KitchenChoiceSheet(title: slot.title, choices: catalog.components,
                                   selected: slot == .first ? first?.id : second?.id) { choice in
                    if slot == .first { first = choice } else { second = choice }
                    choosing = nil
                }
            }
        }
        .onPreferenceChange(KitchenPreviewLoaded.self) { previewLoaded = $0 }
    }

    private func load() async {
        guard catalog == nil else { return }
        let catalog = await ReactionEmoji.kitchenCatalog()
        guard !Task.isCancelled else { return }
        self.catalog = catalog
        first = first ?? catalog?.components.first { $0.id == "1f600" }
        second = second ?? catalog?.components.first { $0.id == "1f431" }
        loaded = true
    }

    private func field(_ slot: Slot, choice: ReactionEmoji.KitchenChoice?) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(slot.title).font(.caption)
            Button { choosing = slot } label: {
                HStack {
                    Text(choice.map { "\($0.emoji) \($0.name)" } ?? "選択").lineLimit(1)
                    Spacer(minLength: 0)
                    Image(systemName: "chevron.up.chevron.down").font(.caption).foregroundStyle(.secondary)
                }
                .padding(.horizontal, AppDesign.spacing).frame(maxWidth: .infinity, minHeight: AppDesign.minimumControlSize)
                .background(.quaternary, in: RoundedRectangle(cornerRadius: 10)).contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("\(slot.title)")
            .accessibilityValue(choice.map { "\($0.emoji) \($0.name)" } ?? "")
            .accessibilityIdentifier("kitchen-\(slot.rawValue)")
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func preview(_ catalog: ReactionEmoji.KitchenCatalog) -> some View {
        let url = first.flatMap { first in second.flatMap { catalog.previewURL(first, $0) } }
        return VStack(spacing: AppDesign.spacing) {
            if let url {
                CachedRemoteImage(stateFor: url, policy: .stored) { state in
                    VStack(spacing: AppDesign.spacing) {
                        if let image = state?.image {
                            Image(uiImage: image).resizable().scaledToFit().frame(width: 80, height: 80)
                                .accessibilityLabel("組み合わせのプレビュー")
                        } else if state?.lastLoadFailed == true {
                            Text("画像を読み込めませんでした。別の組み合わせをお試しください。")
                                .font(.caption).foregroundStyle(.red).multilineTextAlignment(.center)
                        } else {
                            ProgressView()
                            Text("プレビューを読み込み中…").font(.caption).foregroundStyle(.secondary)
                        }
                    }
                    .preference(key: KitchenPreviewLoaded.self, value: state?.image != nil)
                }
            } else {
                Text((first?.emoji ?? "") + (second?.emoji ?? "")).font(.system(size: 48))
                Text("この組み合わせは未対応です。").font(.caption).foregroundStyle(.secondary)
                    .preference(key: KitchenPreviewLoaded.self, value: false)
            }
        }
        .frame(maxWidth: .infinity, minHeight: 160)
        .overlay(RoundedRectangle(cornerRadius: 12).stroke(.separator))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("kitchen-preview")
    }
}

private struct KitchenChoiceSheet: View {
    let title: String
    let choices: [ReactionEmoji.KitchenChoice]
    let selected: String?
    let pick: (ReactionEmoji.KitchenChoice) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var search = ""
    @FocusState private var searchFocused: Bool

    var body: some View {
        let filtered = choices.filter { $0.matches(search) }
        NavigationStack {
            VStack(alignment: .leading, spacing: AppDesign.spacing) {
                AppSearchField(text: $search, prompt: "絵文字を検索", identifier: "kitchen", focused: $searchFocused)
                    .padding(.horizontal, AppDesign.horizontalInset)
                if filtered.isEmpty {
                    ContentUnavailableView("一致する絵文字がありません", systemImage: "magnifyingglass")
                } else {
                    ScrollView {
                        LazyVStack(spacing: 0) {
                            ForEach(filtered) { choice in
                                Button { pick(choice) } label: {
                                    HStack(spacing: AppDesign.spacing) {
                                        Text(choice.emoji).font(.title3).accessibilityHidden(true)
                                        Text(choice.name).foregroundStyle(.primary).lineLimit(1)
                                        Spacer(minLength: 0)
                                        if choice.id == selected { Image(systemName: "checkmark").foregroundStyle(.tint) }
                                    }
                                    .padding(.horizontal, AppDesign.horizontalInset)
                                    .frame(maxWidth: .infinity, minHeight: AppDesign.minimumControlSize, alignment: .leading)
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                                .accessibilityLabel("\(choice.emoji) \(choice.name)")
                                .accessibilityAddTraits(choice.id == selected ? .isSelected : [])
                                .accessibilityIdentifier("pick-kitchen-\(choice.id)")
                            }
                        }
                    }
                    .accessibilityIdentifier("kitchen-choices")
                    .scrollDismissesKeyboard(.interactively)
                }
            }
            .background(AppDesign.background)
            .navigationTitle(title).navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { AppCloseButton { dismiss() } } }
        }
        .presentationDetents([.medium, .large])
    }
}
