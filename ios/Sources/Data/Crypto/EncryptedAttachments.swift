import CryptoKit
import Foundation
import ZooCrypto

/// 暗号化チャンネルの添付の、復号に要る値（`AttachmentInfo.file` の JSON。鍵を含む）を、メモリーだけに覚える。
/// 復号した本文の `attachments` から登録し、添付を開くときに引く。ディスクや同期のキャッシュには書かない
/// （docs/e2ee.md の「暗号化した添付」）。
final class EncryptedAttachmentFiles: @unchecked Sendable {
    static let shared = EncryptedAttachmentFiles()

    private let lock = NSLock()
    private var files: [String: String] = [:]
    private var sizes: [String: Int] = [:]
    private var generation = UUID()

    func register(_ id: String, file: String, size: Int) -> String {
        let token = SHA256.hash(data: Data((id.lowercased() + "\n" + String(size) + "\n" + file).utf8))
            .map { String(format: "%02x", $0) }.joined()
        lock.lock(); defer { lock.unlock() }
        files[token] = file
        sizes[token] = size
        return token
    }

    func file(for id: String) -> String? {
        lock.lock(); defer { lock.unlock() }
        return files[id.lowercased()]
    }

    func removeAll() {
        lock.lock(); defer { lock.unlock() }
        files = [:]
        sizes = [:]
        generation = UUID()
    }

    /// 暗号文を復号する。ハッシュが合わない、長さが違うなどは `nil`（復号できなかったものとして扱う）。
    func decrypt(_ ciphertext: Data, id: String) -> Data? {
        lock.lock()
        let file = files[id.lowercased()], size = sizes[id.lowercased()], version = generation
        lock.unlock()
        guard let file, let plaintext = try? decryptAttachment(file: file, ciphertext: ciphertext),
              plaintext.count == size else { return nil }
        lock.lock(); defer { lock.unlock() }
        guard generation == version, files[id.lowercased()] == file else { return nil }
        return plaintext
    }
}

/// 暗号化チャンネルの添付を、表示と保存に使う形にする（Web の `receivedAttachmentView` と同じ規則）。
/// サーバーは名前と MIME を見られないので、平文の添付で拒否する実行ファイルなどは、受信側で開かせない。
enum ReceivedAttachmentName {
    static let blockedExtensions: Set<String> = ["exe", "com", "scr", "msi", "dll", "so", "dylib", "bat", "cmd", "sh"]
    static let blockedTypes: Set<String> = [
        "application/x-msdownload", "application/x-executable", "application/x-dosexec", "application/x-msdos-program",
        "application/x-sharedlib", "application/x-batch", "application/x-sh"
    ]

    /// 表示や保存の向きを変える双方向の制御文字（U+202E など）と制御文字を `_` に置き換える。
    static func sanitized(_ name: String) -> String {
        String(String.UnicodeScalarView(name.unicodeScalars.map { scalar in
            isBidiControl(scalar) || CharacterSet.controlCharacters.contains(scalar) ? "_" : scalar
        }))
    }

    private static func isBidiControl(_ scalar: Unicode.Scalar) -> Bool {
        switch scalar.value {
        case 0x200E, 0x200F, 0x202A...0x202E, 0x2066...0x2069, 0x061C: true
        default: false
        }
    }

    static func isBlocked(name: String, mimetype: String) -> Bool {
        let type = mimetype.components(separatedBy: ";")[0].trimmingCharacters(in: .whitespaces).lowercased()
        // Web の `fileExtension` と同じく、最後の `.` の後ろ（`.` がなければ名前全体）を拡張子として調べる。
        let ext = name.split(separator: ".", omittingEmptySubsequences: false).last.map { $0.lowercased() } ?? ""
        return blockedExtensions.contains(ext) || blockedTypes.contains(type)
    }
}

extension MessageAttachment {
    /// 復号した本文の添付から、表示用の行を作る。`file` は覚えておき、開くときに復号する。
    /// `serverSensitive` は、サーバーの行の `is_sensitive`（NSFW チャンネルでサーバーが付ける）。本文の `sensitive` との論理和で、ぼかす。
    init(decrypted info: AttachmentInfo, serverSensitive: Bool = false) {
        let name = ReceivedAttachmentName.sanitized(info.name)
        let blocked = ReceivedAttachmentName.isBlocked(name: name, mimetype: info.mimetype)
        self.init(id: info.attachmentId, file_name: name,
                  content_type: blocked ? "application/octet-stream" : info.mimetype,
                  width: info.width.map(Int.init), height: info.height.map(Int.init),
                  is_sensitive: (info.sensitive || serverSensitive) ? true : nil,
                  file_size: Int64(exactly: info.size),
                  encryptedFileID: EncryptedAttachmentFiles.shared.register(info.attachmentId, file: info.file, size: Int(clamping: info.size)))
        encryptedBlocked = blocked
    }
}
