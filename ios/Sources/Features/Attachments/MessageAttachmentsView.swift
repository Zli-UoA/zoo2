import QuickLook
import SwiftUI

struct MessageAttachmentsView: View {
    let attachments: [MessageAttachment]
    let workspace: WorkspaceStore
    let renderState: MessageRenderState
    let channelID: String
    let messageID: String
    let isVisible: Bool
    let galleryOutsets: EdgeInsets
    let showMessageActions: () -> Void
    let messagePressingChanged: (Bool) -> Void

    var body: some View {
        let images = attachments.filter(\.isImage)
        ForEach(attachments) { attachment in
            if images.count > 1, attachment.isImage {
                if attachment.id == images.first?.id {
                    ScrollView(.horizontal) {
                        HStack(alignment: .top, spacing: 8) {
                            ForEach(images) { attachment in
                                let image = renderState.attachment(attachment).image
                                let aspectRatio = image.map { $0.size.width / $0.size.height } ?? attachment.placeholderAspectRatio
                                attachmentView(attachment, imageGallery: images)
                                    .frame(height: image == nil ? 240 : nil)
                                    .aspectRatio(aspectRatio, contentMode: .fit)
                                    .containerRelativeFrame(.horizontal) { width, _ in min(240 * aspectRatio, width) }
                                    .background(.quaternary, in: RoundedRectangle(cornerRadius: AppDesign.cornerRadius))
                                    .clipShape(RoundedRectangle(cornerRadius: AppDesign.cornerRadius))
                                    // クリップだけでは画像間の余白まで操作領域がはみ出すため、表示枠に限定する。
                                    .contentShape(Rectangle())
                            }
                        }
                        .scrollTargetLayout()
                        .background {
                            // 画像列が短い場合の右側も含め、スクロール領域内の余白で長押しを受け取る。
                            GeometryReader { geometry in
                                Color.clear
                                    .containerRelativeFrame(.horizontal) { width, _ in
                                        max(width, geometry.size.width) + galleryOutsets.leading
                                    }
                                    .contentShape(Rectangle())
                                    .onLongPressGesture(perform: showMessageActions, onPressingChanged: messagePressingChanged)
                                    .offset(x: -galleryOutsets.leading)
                                    .accessibilityHidden(true)
                            }
                        }
                    }
                    .scrollTargetBehavior(.viewAligned)
                    .scrollIndicators(.hidden)
                    .contentMargins(.leading, galleryOutsets.leading, for: .scrollContent)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.leading, -galleryOutsets.leading)
                    .padding(.trailing, -galleryOutsets.trailing)
                    .accessibilityIdentifier("message-images-\(messageID)")
                }
            } else {
                let expandsImage = attachment.isImage && attachment.is_sensitive == true
                attachmentView(attachment)
                    // 画像が細くても投稿者欄の幅を縮めず、本文と同じ左端を保つ。
                    .frame(maxWidth: attachment.isImage ? .infinity : nil, alignment: .leading)
                    .padding(.trailing, expandsImage ? -galleryOutsets.trailing : 0)
            }
        }
        .onChange(of: attachments.map(\.id), initial: true) { _, ids in renderState.retainAttachments(Set(ids)) }
    }

    private func attachmentView(_ attachment: MessageAttachment, imageGallery: [MessageAttachment] = []) -> some View {
        AttachmentView(attachment: attachment, workspace: workspace, state: renderState.attachment(attachment),
                       channelID: channelID, messageID: messageID, isVisible: isVisible,
                       imageGallery: imageGallery.map { renderState.attachment($0) },
                       imageWidthInset: galleryOutsets.leading + (attachment.is_sensitive == true ? 0 : galleryOutsets.trailing))
    }
}

private struct AttachmentView: View {
    let attachment: MessageAttachment
    let workspace: WorkspaceStore
    @Bindable var state: AttachmentRenderState
    let channelID: String
    let messageID: String
    let isVisible: Bool
    let imageGallery: [AttachmentRenderState]
    let imageWidthInset: CGFloat
    @State private var opening = false
    @State private var openedFile: DownloadedAttachment?
    @State private var fullScreenExpanded = false

    static let placeholderMinHeight: CGFloat = 80
    private var hidden: Bool { attachment.is_sensitive == true && !state.revealed }
    private var isInGallery: Bool { imageGallery.count > 1 }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if attachment.isImage, hidden {
                sensitivePlaceholder
                if !isInGallery { Text(attachment.file_name).font(.caption).foregroundStyle(.secondary).lineLimit(2) }
            } else if attachment.isImage, let image = state.image {
                if attachment.is_sensitive == true { hideButton }
                if isInGallery {
                    imageButton(image)
                } else {
                    let aspectRatio = image.size.width / image.size.height
                    imageButton(image)
                        .aspectRatio(aspectRatio, contentMode: .fit)
                        .containerRelativeFrame(.horizontal) { width, _ in min(240 * aspectRatio, max(1, width - imageWidthInset)) }
                    Text(attachment.file_name).font(.caption).foregroundStyle(.secondary).lineLimit(2)
                }
            } else if let error = state.error {
                if attachment.isImage, attachment.is_sensitive == true { hideButton }
                Label(error, systemImage: "exclamationmark.triangle").font(.caption)
                if !attachment.encryptedBlocked { Button("再読み込み") { state.retryLoading() } }
            } else if attachment.isImage {
                if attachment.is_sensitive == true { hideButton }
                loadingPlaceholder
            } else if hidden {
                Button { state.revealed = true } label: {
                    Label("センシティブな添付を表示", systemImage: "eye.slash")
                        .padding().frame(maxWidth: .infinity)
                }.buttonStyle(.bordered)
            } else if attachment.isVideo {
                AttachmentVideoView(attachment: attachment, workspace: workspace, channelID: channelID, messageID: messageID,
                                    isVisible: isVisible, thumbnail: state.videoThumbnail)
                Text(attachment.file_name).font(.caption).foregroundStyle(.secondary).lineLimit(2)
            } else if state.url != nil || state.pdfThumbnail != nil {
                if attachment.isPDF {
                    if let pdfThumbnail = state.pdfThumbnail {
                        Button { fullScreenExpanded = true } label: {
                            Image(uiImage: pdfThumbnail).resizable().scaledToFit().frame(maxHeight: 280)
                                .background(.white)
                                .clipShape(RoundedRectangle(cornerRadius: AppDesign.cornerRadius))
                                .overlay { RoundedRectangle(cornerRadius: AppDesign.cornerRadius).strokeBorder(.quaternary) }
                                .frame(maxWidth: .infinity, alignment: .leading)
                        }.buttonStyle(.plain).accessibilityLabel("PDFを全画面で表示：\(attachment.file_name)")
                    }
                } else {
                    Button { opening = true } label: { Label("添付を開く", systemImage: "doc") }
                        .tint(AppDesign.externalLink)
                        .disabled(opening)
                }
                if !isInGallery {
                    Text(attachment.file_name).font(.caption).foregroundStyle(.secondary).lineLimit(2)
                    if let size = attachment.formattedSize {
                        Text(size).font(.caption2).foregroundStyle(.secondary).accessibilityIdentifier("attachment-size-\(attachment.id)")
                    }
                }
            } else { ProgressView("添付を読み込み中…").font(.caption) }
        }
        .accessibilityIdentifier(attachment.isVideo && isVisible && workspace.videoPlayback.session?.attachmentID == attachment.id
                                 ? "attachment-video-player" : "attachment-\(attachment.id)")
        .modifier(AttachmentSaveModifier(attachment: attachment, workspace: workspace, state: state.saveState,
                                         channelID: channelID, isAvailable: !hidden && !attachment.encryptedBlocked))
        .task(id: "\(state.id)-\(hidden)-\(state.retry)") {
            await state.load(workspace: workspace, channelID: channelID)
        }
        .task(id: opening) {
            guard opening else { return }
            defer { opening = false }
            do {
                let generations = workspace.channelRevocationGenerations
                let file = try await DownloadedAttachment.download(attachment, client: workspace.client, channelID: channelID)
                try Task.checkCancellation()
                guard workspace.isChannelAccessCurrent(channelID, since: generations) else { return }
                openedFile = file
            } catch {
                guard !Task.isCancelled else { return }
                state.error = "添付を開けませんでした。"
                if case ZooError.expiredSession = error { workspace.report(error) }
            }
        }
        .quickLookPreview(Binding(get: { openedFile?.url }, set: { if $0 == nil { openedFile = nil } }))
        .transformPreference(ConversationOverlayPresented.self) { covered in
            covered = covered || openedFile != nil || fullScreenExpanded
        }
        .onChange(of: workspace.active) { _, active in if !active { openedFile = nil } }
        .onChange(of: workspace.channelRevocationGenerations[channelID]) { _, _ in openedFile = nil }
        .fullScreenCover(isPresented: $fullScreenExpanded) {
            AttachmentPreview(attachments: isInGallery ? imageGallery : [state], selectedID: attachment.id,
                              workspace: workspace, channelID: channelID)
                .background { AttachmentOrientation().frame(width: 0, height: 0) }
        }
    }

    private func imageButton(_ image: UIImage) -> some View {
        Button {
            fullScreenExpanded = true
        } label: {
            Image(uiImage: image).resizable().scaledToFit().frame(maxHeight: 240)
                .frame(maxWidth: .infinity, alignment: .leading)
                .clipShape(RoundedRectangle(cornerRadius: AppDesign.cornerRadius))
                .contentShape(RoundedRectangle(cornerRadius: AppDesign.cornerRadius))
        }
        .buttonStyle(.plain)
        .accessibilityLabel("画像を拡大：\(attachment.file_name)")
    }

    /// 画像の取得前は、寸法から求めた比率の枠に BlurHash を敷く。取得後の画像と同じ大きさ（高さ最大240）にそろえ、
    /// 表示時に位置や大きさが跳ねないようにする。ギャラリーでは親が枠の大きさを決める。
    @ViewBuilder
    private func framedPlaceholder(minHeight: CGFloat = 0, _ content: some View) -> some View {
        let ratio = attachment.placeholderAspectRatio
        if isInGallery {
            content
        } else {
            // 幅を決めたうえで高さを max(最低高, 幅/比率) にし、背景・ラベル・枠線・タップ領域を同じ寸法にそろえる。
            PlaceholderFrameLayout(ratio: ratio, minHeight: minHeight) { content }
                .containerRelativeFrame(.horizontal) { width, _ in min(240 * ratio, max(1, width - imageWidthInset)) }
                .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private var loadingPlaceholder: some View {
        framedPlaceholder(
            BlurHashPlaceholder(hash: attachment.blurhash)
                .overlay { ProgressView().controlSize(.small) }
                .clipShape(RoundedRectangle(cornerRadius: AppDesign.cornerRadius)))
    }

    /// Web の `SensitiveMedia` と同じく、表示操作までは本体を取得せず、BlurHash と比率の枠だけを出す。
    private var sensitivePlaceholder: some View {
        Button { state.revealed = true } label: {
            // 最低高は表示ボタンの操作領域を確保するため、非表示時のセンシティブ画像にだけ適用する。
            framedPlaceholder(minHeight: Self.placeholderMinHeight,
                BlurHashPlaceholder(hash: attachment.blurhash)
                    .overlay {
                        ViewThatFits(in: .horizontal) {
                            Label("センシティブな添付を表示", systemImage: "eye.slash").padding(12)
                            Image(systemName: "eye.slash").padding(6)
                        }
                        .font(.footnote)
                        .foregroundStyle(.primary)
                        .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 6))
                        .padding(4)
                    }
                    .clipShape(RoundedRectangle(cornerRadius: AppDesign.cornerRadius))
                    .overlay { RoundedRectangle(cornerRadius: AppDesign.cornerRadius).strokeBorder(.quaternary) }
                    .contentShape(RoundedRectangle(cornerRadius: AppDesign.cornerRadius)))
        }
        .buttonStyle(.plain)
        .accessibilityLabel("センシティブな添付を表示")
    }

    private var hideButton: some View {
        Button { state.revealed = false } label: { Label("画像を隠す", systemImage: "eye.slash").font(.caption) }
            .buttonStyle(.bordered)
            .controlSize(.small)
            .accessibilityLabel("センシティブな画像を隠す")
    }
}

/// 提案された幅に対し、高さを `max(minHeight, 幅 / ratio)` にして子へそのまま渡す。
struct PlaceholderFrameLayout: Layout {
    let ratio: Double
    let minHeight: CGFloat

    static func height(width: CGFloat, ratio: Double, minHeight: CGFloat) -> CGFloat {
        max(minHeight, width / max(0.01, CGFloat(ratio)))
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let width = proposal.width ?? 240 * ratio
        return CGSize(width: width, height: Self.height(width: width, ratio: ratio, minHeight: minHeight))
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        for subview in subviews {
            subview.place(at: bounds.origin, proposal: ProposedViewSize(bounds.size))
        }
    }
}
