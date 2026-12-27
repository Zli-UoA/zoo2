import Foundation

struct InvalidInput: Error { let message: String }

@MainActor
struct Operation {
    let name: String
    let input: [String: String]
    let choices: [String: [String]]
    let invoke: @MainActor (Data) async throws -> Void

    init(_ name: String, perform: @escaping @MainActor () async throws -> Void) {
        self.name = name
        input = [:]
        choices = [:]
        invoke = { _ in try await perform() }
    }

    init<Input: Decodable>(_ name: String, _ input: [String: String], choices: [String: [String]] = [:],
                           perform: @escaping @MainActor (Input) async throws -> Void) {
        self.name = name
        self.input = input
        self.choices = choices
        invoke = { data in
            let decoder = JSONDecoder()
            decoder.dateDecodingStrategy = .iso8601
            let value = try decoder.decode(Input.self, from: data)
            try await perform(value)
        }
    }
}

@MainActor
final class Node {
    let name: String
    let state: any Encodable
    let actions: [Operation]
    let child: Node?

    init(_ name: String, state: any Encodable = [String: String](), actions: [Operation] = [], child: Node? = nil) {
        self.name = name
        self.state = state
        self.actions = actions
        self.child = child
    }

    /// コンテナには子へ引き継ぐ操作だけを置き、非表示の画面は木に含めない。
    func focus() -> (leaf: Node, actions: [Operation]) {
        guard let child else { return (self, actions) }
        let focused = child.focus()
        return (focused.leaf, actions + focused.actions)
    }
}

extension Node {
    /// 同じ画面に並ぶ機能は、一方を子にして他方の操作を隠さずに合成する。
    func adding(state extra: any Encodable = [String: String](), actions additional: [Operation] = []) -> Node {
        Node(name, state: CombinedState(base: state, extra: extra), actions: actions + additional, child: child)
    }

    private struct CombinedState: Encodable {
        let base: any Encodable
        let extra: any Encodable

        func encode(to encoder: any Encoder) throws {
            try base.encode(to: encoder)
            try extra.encode(to: encoder)
        }
    }
}
