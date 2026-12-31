import Foundation
import ZooCore

@MainActor
public final class Session {
    private let host = FixtureAccount()
    private let preferences = FixturePreferences()
    private let makeWorkspace: () -> any NavigationContent
    private var workspace: WorkspaceHarness?

    public init(makeWorkspace: @escaping () -> any NavigationContent) {
        self.makeWorkspace = makeWorkspace
        host.account.installed(userID: FixtureAccount.userID)
        host.account.started()
    }

    private func prepare() async {
        guard host.account.state.userID != nil else {
            workspace?.shutdown()
            workspace = nil
            return
        }
        if workspace == nil {
            workspace = WorkspaceHarness(content: makeWorkspace(), account: host.account, preferences: preferences)
        }
        await workspace?.prepare()
    }

    private func focus() -> (leaf: Node, actions: [Operation]) {
        if let workspace { return workspace.node().focus() }
        let account = host.account
        return Node("login", state: account.state, actions: [
            Operation("login") { await account.send(action: .login)?.value },
            Operation("restore") { await account.send(action: .restore)?.value }
        ]).focus()
    }

    /// 1行の操作に対し、成功・失敗を問わず操作後の状態を1行で返す。
    public func respond(to line: String) async throws -> String {
        if workspace == nil { await prepare() }
        let error = await dispatch(line)
        await prepare()
        let (leaf, operations) = focus()
        let actions = operations.filter(\.enabled)
        let disabled = operations.filter { !$0.enabled }
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .iso8601
        let state = try JSONSerialization.jsonObject(with: encoder.encode(leaf.state))
        var result: [String: Any] = [
            "name": leaf.name, "tab": workspace?.core.navigation.state.selectedTab.rawValue ?? "login", "state": state,
            "actions": Dictionary(uniqueKeysWithValues: actions.map { ($0.name, $0.input) }),
        ]
        if !disabled.isEmpty {
            result["disabledActions"] = Dictionary(uniqueKeysWithValues: disabled.map { ($0.name, $0.input) })
        }
        let choices = actions.filter { !$0.choices.isEmpty }
        if !choices.isEmpty { result["choices"] = Dictionary(uniqueKeysWithValues: choices.map { ($0.name, $0.choices) }) }
        if let error { result["error"] = error }
        let data = try JSONSerialization.data(withJSONObject: result, options: [.sortedKeys, .withoutEscapingSlashes])
        return String(decoding: data, as: UTF8.self)
    }

    private func dispatch(_ line: String) async -> String? {
        guard let command = Self.command(line) else { return "ls または do と操作名を指定してください。" }
        if command["command"] as? String == "ls", command.count == 1 { return nil }
        guard command["command"] as? String == "do", let name = command["action"] as? String,
              command.keys.allSatisfy({ ["command", "action", "input"].contains($0) }) else { return "コマンドの形式が不正です。" }
        let actions = focus().actions
        guard let action = actions.first(where: { $0.name == name }), action.enabled else { return "現在の画面では使えない操作です。" }
        guard let input = (command["input"] ?? [:]) as? [String: Any],
              Set(input.keys) == Set(action.input.keys) else { return "入力項目が操作の定義と一致しません。" }
        for (field, allowed) in action.choices {
            guard let value = input[field] as? String, allowed.contains(value) else { return "画面にない対象です。" }
        }
        do {
            try await action.invoke(JSONSerialization.data(withJSONObject: input))
            return nil
        } catch let error as InvalidInput {
            return error.message
        } catch let error as ZooError {
            return error.localizedDescription
        } catch {
            return "入力値の型または形式が不正です。"
        }
    }

    private static func command(_ line: String) -> [String: Any]? {
        let parts = line.split(maxSplits: 2, whereSeparator: \.isWhitespace)
        if parts == ["ls"] { return ["command": "ls"] }
        if parts.first == "do", parts.count >= 2 {
            var command: [String: Any] = ["command": "do", "action": String(parts[1])]
            if parts.count == 3 {
                guard let input = try? JSONSerialization.jsonObject(with: Data(parts[2].utf8)) else { return nil }
                command["input"] = input
            }
            return command
        }
        return try? JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: Any]
    }
}
