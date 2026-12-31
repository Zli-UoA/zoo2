import Foundation
import Testing
import ZooCore

@MainActor
@Suite("公開プロフィールとミニアプリ")
struct ProfileTests {
    private final class Client: ProfileClient {
        var beforeResponse: (() -> Void)?
        var fail = false
        func publicProfile() async throws -> PublicProfile {
            beforeResponse?()
            if fail { throw ZooError.invalidResponse }
            return .init(display_name: "最初", default_display_name: "既定", summary: "")
        }

        func updatePublicProfile(name: String, summary: String) async throws -> PublicProfile {
            beforeResponse?()
            if fail { throw ZooError.invalidResponse }
            return .init(display_name: name, default_display_name: "既定", summary: summary)
        }
    }

    @Test("保存失敗時は入力を保ち、再試行で確定する")
    func edit() async {
        let client = Client()
        let store = ProfileStore(client: client, onExpired: {})
        await store.load()
        client.fail = true
        await store.load()
        #expect(store.state.loadError != nil)
        store.send(action: .edit)
        store.send(action: .setSummary(String(repeating: "あ", count: 1001)))
        #expect(store.send(action: .save) == nil)
        store.send(action: .setSummary("修正後"))
        client.fail = true
        await store.send(action: .save)?.value
        #expect(store.state.saveError != nil && store.state.draft?.summary == "修正後")
        client.fail = false
        await store.send(action: .save)?.value
        #expect(store.state.draft == nil && store.state.profile?.summary == "修正後")
        #expect(store.state.loadError == nil)
    }

    @Test("プロフィールから離れた後の応答を無視する")
    func cancelLoad() async {
        let client = Client()
        let store = ProfileStore(client: client, onExpired: {})
        var loading: Task<Void, Never>?
        client.beforeResponse = { loading?.cancel() }
        loading = Task { await store.load() }
        await loading?.value
        #expect(store.state.profile == nil && store.state.loadError == nil)
    }

    @Test("終了したアカウントに読み込みや保存の結果を戻さない", arguments: [true, false])
    func logout(saving: Bool) async {
        let client = Client()
        let store = ProfileStore(client: client, onExpired: {})
        if saving {
            await store.send(action: .load)?.value
            store.send(action: .edit)
        }
        client.beforeResponse = { [weak store] in store?.shutdown() }
        await store.send(action: saving ? .save : .load)?.value
        #expect(store.state.profile == nil && store.state.draft == nil && !store.state.saving)
    }

    @Test("同意を求めたバージョンだけ起動し、同意の二重送信を防ぐ")
    func consent() async {
        let app = ZapApp(id: UUID(), name: "予定", description: nil, version: UUID(),
                         consented: false, scopes: [], origins: [])
        let launch = ZapLaunch<NSObject>()
        var started: [UUID] = []
        for action in [ZapLaunch<NSObject>.Action.open(app.id, preview: nil), .consent, .consent] {
            await launch.send(action: action, detail: { _ in app }) { value, consent in
                #expect(consent)
                started.append(value.version)
                return NSObject()
            }
        }
        #expect(launch.state.running && started == [app.version])
        await launch.checkAvailability { _ in false }
        #expect(launch.state.failed && !launch.state.running)
    }
}
