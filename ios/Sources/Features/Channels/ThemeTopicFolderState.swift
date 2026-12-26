import Foundation
import Observation

/// テーマトピックのフォルダの開閉。接続先とユーザーごとに端末へ保存する（Web・Android と同じく端末ごとの表示設定）。
@Observable @MainActor
final class ThemeTopicFolderState {
    private(set) var collapsed: Set<String>
    private let defaults: UserDefaults?
    private let key: String

    init(server: String, userID: String, defaults: UserDefaults? = .standard) {
        self.defaults = defaults
        let scope = server.trimmingCharacters(in: CharacterSet(charactersIn: "/")) + "\n" + userID.lowercased()
        key = "theme-topic-folders.v1." + Data(scope.utf8).base64EncodedString()
        collapsed = Set(defaults?.stringArray(forKey: key) ?? [])
    }

    func isOpen(_ prefix: String) -> Bool { !collapsed.contains(prefix) }

    func setOpen(_ prefix: String, _ open: Bool) {
        if open { collapsed.remove(prefix) } else { collapsed.insert(prefix) }
        defaults?.set(collapsed.sorted(), forKey: key)
    }
}
