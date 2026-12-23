import Foundation
import Synchronization
import Testing
import ZooCrypto
@testable import Zoo

@MainActor @Suite("添付の保存", .timeLimit(.minutes(1)))
struct AttachmentSaveTests {
    private let attachmentID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa03"

    @Test("暗号化した動画は、再生用に拡張子の付いた一時ファイルへ復号する")
    func encryptedVideoKeepsExtension() async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        let data = Data("動画の本体".utf8)
        let encrypted = ZooCrypto.encryptAttachment(plaintext: data)
        harness.stub { request in
            if request.url?.host == "api.test.invalid" {
                return (200, [:], Data(#"{"data":{"download_url":"https://storage.test.invalid/encrypted.bin"}}"#.utf8))
            }
            return (200, [:], encrypted.ciphertext)
        }
        // 名前に拡張子があればそれを、なければ MIME から求めた拡張子を、一時ファイルに付ける。
        for (name, mimetype, expected) in [("clip.MP4", "video/quicktime", "mp4"), ("clip", "video/quicktime", "mov")] {
            let attachment = MessageAttachment(decrypted: AttachmentInfo(attachmentId: UUID().uuidString,
                name: name, mimetype: mimetype, size: UInt64(data.count), width: nil, height: nil,
                sensitive: false, file: encrypted.file))
            let file = try await harness.client.attachmentFile(attachment, channelID: nil)
            #expect(file.url.pathExtension == expected, "\(name)")
            #expect(try Data(contentsOf: file.url) == data)
        }
        #expect(MessageAttachment(id: "x", file_name: "a.b/../c", content_type: "application/octet-stream").temporaryPathExtension == nil)
    }

    @Test("暗号化した一般添付を検証し、正常な本文だけを元のファイル名で開く", arguments: [false, true])
    func encryptedDocument(corrupt: Bool) async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        let data = Data("名前,件数\n動物園,3\n".utf8)
        let encrypted = ZooCrypto.encryptAttachment(plaintext: data)
        let ciphertext: Data = {
            var value = encrypted.ciphertext
            if corrupt { value[0] ^= 1 }
            return value
        }()
        let attachment = MessageAttachment(decrypted: AttachmentInfo(attachmentId: UUID().uuidString,
            name: "report.csv", mimetype: "text/csv", size: UInt64(data.count), width: nil, height: nil,
            sensitive: false, file: encrypted.file))
        let key = try #require(attachment.encryptedFileID)
        harness.stub { request in
            if request.url?.host == "api.test.invalid" {
                return (200, [:], Data(#"{"data":{"download_url":"https://storage.test.invalid/encrypted.bin"}}"#.utf8))
            }
            #expect(request.value(forHTTPHeaderField: "Authorization") == nil)
            return (200, [:], ciphertext)
        }
        if corrupt {
            await #expect(throws: (any Error).self) {
                _ = try await DownloadedAttachment.download(attachment, client: harness.client)
            }
            return
        }
        let file = try await DownloadedAttachment.download(attachment, client: harness.client)
        #expect(file.url.isFileURL)
        #expect(file.url.lastPathComponent == "report.csv")
        #expect(try Data(contentsOf: file.url) == data)
        #expect(EncryptedAttachmentFiles.shared.decrypt(encrypted.ciphertext, id: key) == data)
    }

    @Test("保存ごとに署名を更新し、認証トークンを渡さずに元データを保存する")
    func downloadOriginal() async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        let original = PreviewPDF.data
        let signatures = Mutex(0)
        harness.stub { request in
            if request.url?.host == "api.test.invalid" {
                #expect(request.url?.path == "/api/attachments/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa03/url")
                #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer test-access")
                let count = signatures.withLock { $0 += 1; return $0 }
                return (200, [:], Data("{\"data\":{\"download_url\":\"https://storage.test.invalid/file?signature=\(count)\"}}".utf8))
            }
            #expect(request.value(forHTTPHeaderField: "Authorization") == nil)
            #expect(request.url?.host == "storage.test.invalid" && request.url?.path == "/file")
            #expect(request.url?.query == "signature=\(signatures.withLock { $0 })")
            return (200, [:], original)
        }
        let attachment = MessageAttachment(id: attachmentID, file_name: "確認資料.pdf", content_type: "application/pdf")
        let first = try await DownloadedAttachment.download(attachment, client: harness.client)
        let second = try await DownloadedAttachment.download(attachment, client: harness.client)
        #expect(signatures.withLock { $0 } == 2)
        #expect(first.url != second.url)
        #expect(first.url.lastPathComponent == "確認資料.pdf")
        #expect(try Data(contentsOf: first.url) == original)
        #expect(try Data(contentsOf: second.url) == original)
    }

    @Test("ファイル名によるパス逸脱を防ぎ、解放時に一時ディレクトリを削除する", arguments: [
        ("../../資料.pdf", "資料.pdf"), ("..\\資料.pdf", "資料.pdf"),
        ("..", "添付ファイル.pdf"), ("", "添付ファイル.pdf"), ("資料", "資料.pdf")
    ])
    func fileLifetime(name: String, expected: String) async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        stubDownload(harness)
        let attachment = MessageAttachment(id: attachmentID, file_name: name, content_type: "application/pdf")
        var file: DownloadedAttachment? = try await DownloadedAttachment.download(attachment, client: harness.client)
        let url = try #require(file?.url)
        #expect(url.lastPathComponent == expected)
        #expect(url.deletingLastPathComponent().deletingLastPathComponent().standardizedFileURL == FileManager.default.temporaryDirectory.standardizedFileURL)
        #expect(FileManager.default.fileExists(atPath: url.path))
        file = nil
        #expect(!FileManager.default.fileExists(atPath: url.deletingLastPathComponent().path))
    }

    @Test("ストレージの取得失敗ではファイルを返さず、ログイン期限切れとも区別する", arguments: [401, 403, 500])
    func storageFailure(status: Int) async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        stubDownload(harness, status: status)
        let attachment = MessageAttachment(id: attachmentID, file_name: "資料.pdf", content_type: "application/pdf")
        do {
            _ = try await DownloadedAttachment.download(attachment, client: harness.client)
            Issue.record("取得失敗を保存成功にしてはいけません")
        } catch let error as ZooError {
            guard case .rejected(let received, _) = error else { Issue.record("ストレージの失敗でログアウトしてはいけません"); return }
            #expect(received == status)
        }
    }

    @Test("キャンセル済みの保存では通信しない")
    func cancellation() async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        harness.stub { _ in Issue.record("キャンセル後に通信してはいけません"); return (500, [:], Data()) }
        let attachment = MessageAttachment(id: attachmentID, file_name: "資料.pdf", content_type: "application/pdf")
        let task = Task {
            withUnsafeCurrentTask { $0?.cancel() }
            return try await DownloadedAttachment.download(attachment, client: harness.client)
        }
        await #expect(throws: CancellationError.self) { try await task.value }
    }

    @Test("対象会話の失効・ログアウトでは保存を止め、別会話の失効では完了する", arguments: ["対象", "ログアウト", "別会話", "会話不明"])
    func invalidationBeforeExport(reason: String) async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        let started = AsyncStream<Void>.makeStream(), release = AsyncStream<Void>.makeStream()
        defer { started.continuation.finish(); release.continuation.finish() }
        harness.stub { request in
            if request.url?.host == "api.test.invalid" {
                return (200, [:], Data(#"{"data":{"download_url":"https://storage.test.invalid/file"}}"#.utf8))
            }
            started.continuation.yield(())
            for await _ in release.stream { break }
            return (200, [:], Data("失効前の添付".utf8))
        }
        let workspace = WorkspaceStore(client: harness.client, user: Person(id: "u", user_name: "user", display_name: "利用者"), recentEmojiDefaults: nil)
        defer { workspace.shutdown() }
        let state = AttachmentSaveState()
        state.save(.files, attachment: MessageAttachment(id: attachmentID, file_name: "資料.pdf", content_type: "application/pdf"), workspace: workspace, channelID: reason == "会話不明" ? nil : "channel")
        let saving = try #require(state.task)
        let completion = Task { await saving.value; started.continuation.finish() }
        defer { saving.cancel(); completion.cancel(); state.dismissFileExport() }
        var iterator = started.stream.makeAsyncIterator()
        try #require(await iterator.next() != nil)
        if reason == "ログアウト" { workspace.shutdown() }
        else { workspace.revokeChannel(reason == "対象" ? "channel" : "other") }
        release.continuation.finish()
        await saving.value
        #expect(!state.isSaving)
        if reason == "別会話" {
            let file = try #require(state.exportedFile)
            #expect(try Data(contentsOf: file.url) == Data("失効前の添付".utf8))
            #expect(state.notice == nil)
        } else { #expect(state.exportedFile == nil && state.notice != nil) }
    }

    private func stubDownload(_ harness: ChatHarness, status: Int = 200) {
        harness.stub { request in
            if request.url?.host == "api.test.invalid" {
                return (200, [:], Data(#"{"data":{"download_url":"https://storage.test.invalid/file"}}"#.utf8))
            }
            return (status, [:], Data("保存対象の元データ".utf8))
        }
    }

    @Test("呼び出し元がキャンセルされても保存を完了し、連打しても重複実行しない")
    func savingSurvivesViewCancellation() async throws {
        let harness = try ChatHarness()
        defer { harness.close() }
        let downloads = Mutex(0)
        harness.stub { request in
            if request.url?.host == "api.test.invalid" {
                return (200, [:], Data(#"{"data":{"download_url":"https://storage.test.invalid/file"}}"#.utf8))
            }
            downloads.withLock { $0 += 1 }
            return (200, [:], Data("保存するデータ".utf8))
        }
        let workspace = WorkspaceStore(client: harness.client,
                                       user: Person(id: "保存テスト", user_name: "save-test", display_name: "確認用"),
                                       recentEmojiDefaults: nil)
        let state = AttachmentSaveState()
        let attachment = MessageAttachment(id: attachmentID, file_name: "資料.pdf", content_type: "application/pdf")
        let caller = Task {
            state.save(.files, attachment: attachment, workspace: workspace)
            state.save(.files, attachment: attachment, workspace: workspace)
            withUnsafeCurrentTask { $0?.cancel() }
            await state.task?.value
        }
        await caller.value
        #expect(downloads.withLock { $0 } == 1)
        #expect(!state.isSaving)
        #expect(state.task == nil)
        #expect(state.notice == nil)
        let url = try #require(state.exportedFile?.url)
        #expect(try Data(contentsOf: url) == Data("保存するデータ".utf8))
        #expect(state.presentsFileExport)
        state.dismissFileExport()
        #expect(!state.presentsFileExport)
        #expect(!FileManager.default.fileExists(atPath: url.path))
    }
}
