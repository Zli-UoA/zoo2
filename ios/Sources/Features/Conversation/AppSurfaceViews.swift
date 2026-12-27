import SwiftUI

/// 旧形式の `app_blocks`。カードと文章はそのまま描き、button・input・select は部品（`ComponentControlView`）として描く。
/// アプリがあるとき（`target.appID`）に操作でき、送るのは Web の `LegacyBlocks` と同じ（button・select は押したときに、input は値を持つだけ）。
struct LegacyBlocksView: View {
    let blocks: [AppBlock]
    let message: Message
    let workspace: WorkspaceStore
    let isVisible: Bool
    var identifier = "message-blocks"
    @State private var interaction: ComponentInteraction

    init(blocks: [AppBlock], message: Message, workspace: WorkspaceStore, isVisible: Bool, identifier: String = "message-blocks",
         target: ComponentInteraction.Target = .init(), onDone: @escaping () -> Void = {}) {
        self.blocks = blocks
        self.message = message
        self.workspace = workspace
        self.isVisible = isVisible
        self.identifier = identifier
        let interaction = ComponentInteraction(document: Self.document(blocks), target: target, client: workspace.client)
        interaction.onInvoked = { [weak workspace] in workspace?.appSurfaces.watch() }
        interaction.onDone = onDone
        interaction.onExpiredSession = { [weak workspace] in workspace?.onExpiredSession?() }
        _interaction = State(initialValue: interaction)
    }

    static func document(_ blocks: [AppBlock]) -> ComponentDocument {
        ComponentDocument(flags: 0, components: blocks.compactMap(\.control))
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            ForEach(Array(blocks.enumerated()), id: \.offset) { index, block in
                switch block {
                case .card(let card):
                    MessageCardView(card: card, attachment: true, identifier: "\(identifier)-\(index)")
                case .text(let text):
                    Text(text).font(.subheadline).frame(maxWidth: .infinity, alignment: .leading)
                case .button:
                    if let control = block.control { ComponentControlView(component: control, labelled: interaction.target.submit) }
                case .input(let label, _, _), .select(let label, _, _):
                    VStack(alignment: .leading, spacing: 2) {
                        Text(label).font(.subheadline)
                        if let control = block.control { ComponentControlView(component: control, labelled: interaction.target.submit) }
                    }
                }
            }
            if interaction.target.submit {
                Button("送信") { Task { await interaction.submit() } }
                    .buttonStyle(.borderedProminent).controlSize(.small).disabled(interaction.busy || !interaction.uploading.isEmpty)
                    .accessibilityIdentifier(identifier + "-submit")
            }
            if let error = interaction.error {
                Text(error).font(.caption).foregroundStyle(.red).accessibilityIdentifier(identifier + "-error")
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .environment(\.componentContext, ComponentContext(message: message, workspace: workspace, isVisible: isVisible, files: [],
                                                          interaction: interaction))
        .onChange(of: blocks) { _, new in interaction.reset(to: Self.document(new)) }
        .accessibilityIdentifier(identifier)
    }
}

extension AppSurface {
    /// 画面の文書から読めるブロック。`{"blocks":[...]}` か、旧形式の配列。
    var legacyBlocks: [AppBlock] {
        if case .object(let object) = document { return MessageCards.blocks(object["blocks"]) }
        return MessageCards.blocks(document)
    }
}

/// アプリの画面 1 つの中身。部品の文書か、旧形式のブロック。
struct AppSurfaceContent: View {
    let surface: AppSurface
    let workspace: WorkspaceStore
    /// モーダル。入力を送信ボタンでまとめて送る。
    var submit = false
    var onDone: () -> Void = {}

    var body: some View {
        let target = ComponentInteraction.Target(appID: surface.app_id, messageID: nil, surfaceID: surface.id,
                                                 channelID: surface.channel_id, submit: submit)
        // 画面の描画に使う投稿。本文は持たず、MFM と絵文字の参照元としてだけ使う。
        let message = Message(id: surface.id, user_id: workspace.user.id, channel_id: surface.channel_id ?? "", content: "",
                              created_at: "1970-01-01T00:00:00Z")
        if let document = MessageComponents.parse(surface.document) {
            ComponentTreeView(document: document, message: message, workspace: workspace, isVisible: true,
                              identifier: "app-surface-" + surface.id, target: target, onDone: onDone)
        } else {
            LegacyBlocksView(blocks: surface.legacyBlocks, message: message, workspace: workspace, isVisible: true,
                             identifier: "app-surface-" + surface.id, target: target, onDone: onDone)
        }
    }
}

/// アプリのモーダル。閉じる（取り消し）はサーバーの画面も消す。送信が成功したときは、呼び出し側が手元で外す。
struct AppModalView: View {
    let surface: AppSurface
    let workspace: WorkspaceStore
    let onDone: () -> Void
    let onClose: () -> Void

    var body: some View {
        NavigationStack {
            ScrollView {
                AppSurfaceContent(surface: surface, workspace: workspace, submit: true, onDone: onDone)
                    .padding()
            }
            .navigationTitle(surface.name).navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("閉じる", action: onClose) } }
        }
        .presentationDetents([.medium, .large])
        .accessibilityIdentifier("app-modal")
    }
}

/// そのチャンネルにだけ出る、あなた宛ての応答（一時の返信）。
struct AppEphemeralView: View {
    let channelID: String
    let workspace: WorkspaceStore

    var body: some View {
        let surfaces = workspace.appSurfaces.ephemerals(in: channelID)
        if !surfaces.isEmpty {
            ScrollView {
                VStack(spacing: 8) {
                    ForEach(surfaces) { surface in
                        VStack(alignment: .leading, spacing: 4) {
                            HStack {
                                Text("\(surface.name) · あなただけに表示").font(.caption.weight(.medium))
                                Spacer()
                                Button("閉じる") { Task { await workspace.appSurfaces.send(action: .dismiss(surface.id)) } }
                                    .font(.caption).accessibilityIdentifier("app-ephemeral-close")
                            }
                            AppSurfaceContent(surface: surface, workspace: workspace)
                        }
                        .padding(10)
                        .background(AppDesign.surface, in: RoundedRectangle(cornerRadius: 12))
                        .overlay(RoundedRectangle(cornerRadius: 12).stroke(.secondary.opacity(0.25)))
                    }
                }
                .padding(.horizontal, 12).padding(.top, 8)
            }
            .frame(maxHeight: 240)
            .accessibilityIdentifier("app-ephemeral")
        }
    }
}
