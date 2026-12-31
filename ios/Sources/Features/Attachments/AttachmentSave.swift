import ZooCore
import Photos
import SwiftUI
import UniformTypeIdentifiers

struct DownloadedAttachment: Identifiable, Sendable {
    let id = UUID()
    let url: URL
    private let directory: AttachmentFile

    @MainActor
    static func download(_ attachment: MessageAttachment, client: any ChatClient, channelID: String? = nil) async throws -> Self {
        try Task.checkCancellation()
        let file = try await client.attachmentFile(attachment, channelID: channelID)
        return try await move(file, attachment: attachment)
    }

    @concurrent
    private static func move(_ file: AttachmentFile, attachment: MessageAttachment) async throws -> Self {
        try Task.checkCancellation()
        let directory = AttachmentFile(url: FileManager.default.temporaryDirectory.appending(path: UUID().uuidString))
        try FileManager.default.createDirectory(at: directory.url, withIntermediateDirectories: true)
        let url = directory.url.appendingPathComponent(fileName(for: attachment))
        try FileManager.default.moveItem(at: file.url, to: url)
        try Task.checkCancellation()
        return Self(url: url, directory: directory)
    }

    private static func fileName(for attachment: MessageAttachment) -> String {
        let lastComponent = (attachment.file_name.replacingOccurrences(of: "\\", with: "/") as NSString).lastPathComponent
        var name = lastComponent.components(separatedBy: .controlCharacters).joined(separator: "_")
            .replacingOccurrences(of: ":", with: "_")
        if ["", ".", "..", "/"].contains(name) { name = "添付ファイル" }
        let mime = attachment.content_type.components(separatedBy: ";")[0].trimmingCharacters(in: .whitespaces).lowercased()
        if (name as NSString).pathExtension.isEmpty, let suffix = UTType(mimeType: mime)?.preferredFilenameExtension {
            name += "." + suffix
        }
        return name
    }
}

enum AttachmentPhotoLibrary {
    static func authorize() async throws {
        let status = await PHPhotoLibrary.requestAuthorization(for: .addOnly)
        try Task.checkCancellation()
        guard status == .authorized || status == .limited else { throw AttachmentSaveError.photoAccessDenied }
    }

    static func save(_ file: DownloadedAttachment, attachment: MessageAttachment) async throws {
        try Task.checkCancellation()
        try await PHPhotoLibrary.shared().performChanges {
            let options = PHAssetResourceCreationOptions()
            options.originalFilename = attachment.file_name
            PHAssetCreationRequest.forAsset().addResource(with: attachment.isVideo ? .video : .photo,
                                                        fileURL: file.url, options: options)
        }
    }
}

enum AttachmentSaveError: LocalizedError {
    case photoAccessDenied

    var errorDescription: String? {
        "写真への追加が許可されていません。設定アプリでZooの写真への追加を許可するか、「ファイルに保存」を選んでください。"
    }
}

typealias AttachmentSaveState = ChatAttachmentExport<DownloadedAttachment>

extension ChatAttachmentExport where File == DownloadedAttachment {
    func save(_ destination: Destination, attachment: MessageAttachment, workspace: WorkspaceStore, channelID: String? = nil) {
        let client = workspace.client
        let generations = workspace.channelRevocationGenerations
        save(destination, allowed: { [weak workspace] in
            workspace?.isChannelAccessCurrent(channelID, since: generations) == true
        }, authorize: {
            try await AttachmentPhotoLibrary.authorize()
        }, download: {
            try await DownloadedAttachment.download(attachment, client: client, channelID: channelID)
        }, write: { file in
            try await AttachmentPhotoLibrary.save(file, attachment: attachment)
        }, describe: { ($0 as? AttachmentSaveError)?.localizedDescription },
             expired: { [weak workspace] in workspace?.report(ZooError.expiredSession) })
    }
}

struct AttachmentSaveModifier: ViewModifier {
    let attachment: MessageAttachment
    let workspace: WorkspaceStore
    @Bindable var state: AttachmentSaveState
    var channelID: String? = nil
    var isAvailable = true
    private var isMedia: Bool { attachment.isImage || attachment.isVideo }

    func body(content: Content) -> some View {
        content
            .contextMenu {
                if isAvailable {
                    Button { state.save(isMedia ? .photos : .files, attachment: attachment, workspace: workspace, channelID: channelID) } label: {
                        Label("保存", systemImage: "square.and.arrow.down")
                    }
                    .disabled(state.isSaving)
                    .accessibilityIdentifier("attachment-save")
                    if isMedia {
                        Button { state.save(.files, attachment: attachment, workspace: workspace, channelID: channelID) } label: {
                            Label("ファイルに保存", systemImage: "folder")
                        }
                        .disabled(state.isSaving)
                    }
                }
            }
            .overlay(alignment: .topTrailing) {
                if state.isSaving {
                    ProgressView("保存中…").padding(10).background(.regularMaterial, in: .rect(cornerRadius: 10))
                        .allowsHitTesting(false)
                }
            }
            .sheet(isPresented: Binding(get: { state.presentsFileExport }, set: { if !$0 { state.dismissFileExport() } })) {
                Group {
                    if let file = state.exportedFile {
                        AttachmentExportPicker(file: file)
                    } else {
                        VStack(spacing: 20) {
                            if let notice = state.notice {
                                Text(notice.title).font(.headline)
                                Text(notice.message)
                                Button("再試行") { state.save(.files, attachment: attachment, workspace: workspace, channelID: channelID) }
                            } else {
                                ProgressView("保存の準備中…")
                            }
                            Button(state.notice == nil ? "キャンセル" : "閉じる", role: .cancel) { state.dismissFileExport() }
                        }
                        .padding()
                    }
                }
                // 保存先を選ぶ前にプレビューが閉じられ、書き出し先を失うことを防ぐ。
                .interactiveDismissDisabled(state.isSaving)
            }
            .alert(state.notice?.title ?? "", isPresented: Binding(get: { state.notice != nil && !state.presentsFileExport }, set: { if !$0 { state.notice = nil } })) {
                Button("閉じる", role: .cancel) { state.notice = nil }
            } message: { Text(state.notice?.message ?? "") }
            .preference(key: ConversationOverlayPresented.self, value: state.presentsFileExport || state.notice != nil)
    }
}

private struct AttachmentExportPicker: UIViewControllerRepresentable {
    let file: DownloadedAttachment
    @Environment(\.dismiss) private var dismiss

    func makeCoordinator() -> Coordinator { Coordinator(file: file, dismiss: { dismiss() }) }

    func makeUIViewController(context: Context) -> UIDocumentPickerViewController {
        let picker = UIDocumentPickerViewController(forExporting: [file.url], asCopy: true)
        picker.delegate = context.coordinator
        picker.view.accessibilityIdentifier = "attachment-export-picker"
        return picker
    }

    func updateUIViewController(_ controller: UIDocumentPickerViewController, context: Context) {}

    final class Coordinator: NSObject, UIDocumentPickerDelegate {
        // 書き出しが終わるまで元ファイルを保持し、終了・キャンセル時に一時ディレクトリごと解放する。
        let file: DownloadedAttachment
        let dismiss: () -> Void
        init(file: DownloadedAttachment, dismiss: @escaping () -> Void) { self.file = file; self.dismiss = dismiss }
        func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) { dismiss() }
        func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) { dismiss() }
    }
}
