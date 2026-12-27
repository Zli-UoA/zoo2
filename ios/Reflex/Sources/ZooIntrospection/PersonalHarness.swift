import Foundation
import ZooCore
import ZooFixtures

@MainActor
final class FixtureAccount: AccountHost, LogoutDevice {
    static let userID = "99999999-9999-4999-8999-999999999999"
    lazy var account = AccountStore(host: self)
    var logoutDevice: (any LogoutDevice)? { self }

    func prepareLogout() async -> Int? { 1 }
    func finishLogout() async throws {}
    func cancelLogout() {}
    func discardAccountNotifications() {}
    func clearCredentials() {}
    func connect(interactive: Bool) async { account.installed(userID: Self.userID) }
}

@MainActor
private final class FixtureDevice: ProfileClient, PushSettings, MicrophoneTest, SurfaceClient {
    var profile = PublicProfile(display_name: "", default_display_name: "あなた", summary: "")
    var enabled = false
    let registrationFailed = false
    var status: String { enabled ? "通知を受信できます" : "通知は無効です" }
    var canSendTest: Bool { enabled }
    let sendingTest = false
    var testStatus: String?
    var running = false
    var level: Float { running ? 0.5 : 0 }
    let failure: String? = nil
    var surfaces: [AppSurface] = []

    func enable() async { enabled = true }
    func disable() { enabled = false; testStatus = nil }
    func sendTest() async { testStatus = "この端末でテスト通知を受信しました。" }
    func start() { running = true }
    func stop() { running = false }
    func appSurfaces() async throws -> [AppSurface] { surfaces }
    func dismissAppSurface(id: String) async throws { surfaces.removeAll { $0.id == id } }
    func publicProfile() async throws -> PublicProfile { profile }

    func updatePublicProfile(name: String, summary: String) async throws -> PublicProfile {
        profile.display_name = name.trimmingCharacters(in: .whitespacesAndNewlines)
        profile.summary = summary
        return profile
    }
}

private struct TextInput: Decodable { let text: String }
private struct AppearanceInput: Decodable { let appearance: AppearancePreference }
private struct AppInput: Decodable { let id: UUID }

@MainActor
final class FixturePreferences {
    var siri = SiriPermission.notDetermined
    var appearance = AppearancePreference.system
    var homeVisible = true
}

@MainActor
final class PersonalHarness {
    private let preferences: FixturePreferences

    init(preferences: FixturePreferences) { self.preferences = preferences }

    private let device = FixtureDevice()
    private final class Runtime {}
    private lazy var surfaces = AppSurfaces(client: device)
    private var catalog = ZapCatalog()
    private var launch: ZapLaunch<Runtime>?
    lazy var profile = ProfileStore(client: device, onExpired: {})
    var canUseMicrophone: () -> Bool = { true }
    lazy var settings = SettingsStore(appearance: preferences.appearance, save: { [preferences] in preferences.appearance = $0 },
        homeVisible: preferences.homeVisible, saveHomeVisibility: { [preferences] in preferences.homeVisible = $0 }, push: device,
        microphone: { [device] in device }, canTest: { [weak self] in self?.canUseMicrophone() == true },
        permission: { [preferences] in preferences.siri }, authorize: { [preferences] in preferences.siri = .authorized })

    func shutdown() {
        settings.send(action: .stopMicrophone)
        surfaces.shutdown()
        profile.shutdown()
    }

    func modal(account: AccountStore) -> Node? {
        if let prompt = account.state.logoutPrompt {
            return Node("logout", state: prompt, actions: [
                Operation("cancelLogout") { account.send(action: .cancelLogout) },
                Operation("confirmLogout") { await account.send(action: .confirmLogout)?.value }
            ])
        }
        if let surface = surfaces.modal {
            return Node("appModal", state: surface, actions: [
                Operation("dismissSurface") { await self.surfaces.send(action: .dismiss(surface.id)) }
            ])
        }
        if profile.state.showingCatalog { return catalogNode() }
        if let draft = profile.state.draft {
            var actions = [
                Operation("setName", ["text": "string"]) { (input: TextInput) in self.profile.send(action: .setName(input.text)) },
                Operation("setSummary", ["text": "string"]) { (input: TextInput) in self.profile.send(action: .setSummary(input.text)) },
                Operation("cancelEdit") { self.profile.send(action: .cancelEdit) }
            ]
            if draft.canSave { actions.append(Operation("saveProfile") { await self.profile.send(action: .save)?.value }) }
            return Node("profileEditor", state: profile.state, actions: actions)
        }
        return nil
    }

    func showSurface() async {
        device.surfaces = [AppSurface(id: "sample-modal", kind: "modal", app_id: "sample-app",
                                      name: "日程の確認", channel_id: nil, document: .object([:]))]
        await surfaces.send(action: .refresh)
    }

    private struct Visibility: Decodable { let visible: Bool }

    func node(_ base: Node, account: AccountStore) -> Node {
        if base.name == "profile" {
            let catalog = Operation("openZap") {
                self.profile.send(action: .showCatalog(true))
                self.catalog = ZapCatalog()
                await self.catalog.send(action: .load) { _ in .init(items: [.sample], next: nil) }
            }
            guard settings.state.homeVisible else { return base.adding(actions: [catalog]) }
            return base.adding(state: profile.state, actions: [
                Operation("reloadProfile") { await self.profile.load() },
                Operation("editProfile") { self.profile.send(action: .edit) },
                catalog
            ])
        }
        let settings = settings
        var actions = [
            Operation("setHomeVisible", ["visible": "boolean"]) { (input: Visibility) in
                settings.send(action: .setHomeVisible(input.visible))
            },
            Operation("setAppearance", ["appearance": "system|light|dark"]) { (input: AppearanceInput) in
                settings.send(action: .setAppearance(input.appearance))
            },
            Operation("beginLogout") { await account.send(action: .beginLogout)?.value }
        ]
        if settings.state.enabled {
            actions.append(Operation("disablePush") { settings.send(action: .disablePush) })
            if settings.state.canSendTest {
                actions.append(Operation("testPush") { await settings.send(action: .testPush)?.value })
            }
        } else { actions.append(Operation("enablePush") { await settings.send(action: .enablePush)?.value }) }
        if settings.state.siri == .notDetermined {
            actions.append(Operation("authorizeSiri") { await settings.send(action: .authorizeSiri)?.value })
        }
        if settings.state.microphoneRunning {
            actions.append(Operation("stopMicrophone") { settings.send(action: .stopMicrophone) })
        } else if canUseMicrophone() {
            actions.append(Operation("startMicrophone") { settings.send(action: .startMicrophone) })
        }
        return base.adding(state: settings.state, actions: actions)
    }

    private func catalogNode() -> Node {
        if let launch {
            var actions = [Operation("goBack") { self.launch = nil }]
            if !launch.state.running, launch.state.app?.consented == false {
                actions.append(Operation("consent") {
                    await launch.send(action: .consent, detail: { _ in .sample }) { _, _ in Runtime() }
                })
            }
            return Node("zapApp", state: launch.state, actions: actions)
        }
        return Node("zapCatalog", state: catalog.state, actions: [
            Operation("openApp", ["id": "uuid"], choices: ["id": catalog.state.apps.map { $0.id.uuidString.lowercased() }]) {
                (input: AppInput) in
                let launch = ZapLaunch<Runtime>()
                self.launch = launch
                await launch.send(action: .open(input.id, preview: nil), detail: { _ in .sample }) { _, _ in Runtime() }
            },
            Operation("closeZap") { self.profile.send(action: .showCatalog(false)) }
        ])
    }
}
