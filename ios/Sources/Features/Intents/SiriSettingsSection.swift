import Intents
import AppIntents
import SwiftUI
import ZooCore

extension NotificationController: PushSettings {}
extension CallMicrophoneTest: MicrophoneTest {}

extension AppSession {
    func makeSettings() -> SettingsStore {
        let stored = UserDefaults.standard.string(forKey: AppearancePreference.key)
        return SettingsStore(appearance: stored.flatMap(AppearancePreference.init(rawValue:)) ?? .system,
            save: { UserDefaults.standard.set($0.rawValue, forKey: AppearancePreference.key) },
            homeVisible: HomeVisibilityPreference.isVisible(in: .standard),
            saveHomeVisibility: { UserDefaults.standard.set($0, forKey: HomeVisibilityPreference.key) },
            push: notifications, microphone: { [weak self] in self?.workspace?.calls.microphoneTest },
            canTest: { [weak self] in
                guard let workspace = self?.workspace else { return false }
                return workspace.calls.channel == nil && workspace.calls.invitations.isEmpty &&
                    workspace.systemCalls?.isManagingCall != true
            }, permission: {
                switch INPreferences.siriAuthorizationStatus() {
                case .authorized: .authorized
                case .notDetermined: .notDetermined
                case .denied: .denied
                case .restricted: .restricted
                @unknown default: .unknown
                }
            }, authorize: { [weak self] in
                await withCheckedContinuation { continuation in
                    INPreferences.requestSiriAuthorization { _ in continuation.resume() }
                }
                SiriVocabulary.update(self?.workspace)
            })
    }
}

struct SiriSettingsSection: View {
    let workspace: WorkspaceStore?
    let settings: SettingsStore
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        Section {
            switch settings.state.siri {
            case .authorized:
                Text("SiriからDMへの送信や音声通話を利用できます。")
            case .notDetermined:
                Button("SiriでZooを使えるようにする") { settings.send(action: .authorizeSiri) }
                    .disabled(settings.state.requestingSiri)
                    .accessibilityIdentifier("enable-siri")
            case .denied:
                Text("Siriの利用が許可されていません。iOSの設定で許可してください。")
            case .restricted:
                Text("この端末ではSiriの利用が制限されています。")
            case .unknown:
                Text("Siriの利用状況を確認できません。")
            }
            if let settings = URL(string: UIApplication.openSettingsURLString) {
                Link("iOSのZoo設定を開く", destination: settings)
                    .tint(AppDesign.externalLink)
            }
            NavigationLink("宛先を固定して使う") { FixedRecipientShortcutGuide() }
                .accessibilityIdentifier("fixed-recipient-shortcut-guide")
        } header: {
            Text("Siri")
        } footer: {
            Text("対応するSiri AIでは「Zooで○○に電話して」「Zooで○○にこんにちはと送って」のように話しかけます。DMの下書きも作成でき、ショートカットの手動作成は不要です。メンバー名と依頼内容をSiriと共有します。")
        }
        .onAppear { settings.send(action: .refreshSiri) }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active {
                settings.send(action: .refreshSiri)
                SiriVocabulary.update(workspace)
            }
        }
    }
}

private struct FixedRecipientShortcutGuide: View {
    var body: some View {
        AppForm {
            Section {
                Text("Siriにはその都度宛先を指定できます。よく使うDMの相手を固定したい場合は、任意でショートカットを保存できます。")
                ShortcutsLink()
                    .accessibilityIdentifier("open-zoo-shortcuts")
            }
            Section("最初に設定すること") {
                Text("1.「ショートカット」アプリで新規ショートカットを作成します。")
                Text("2. Zooの「Zooでメッセージを送る」を追加し、DMの宛先を選びます。")
                Text("3. メッセージ欄を長押しし、変数の「毎回尋ねる」を選びます。宛先は選んだままにします。")
                Text("4.「作業報告」など、呼びやすいショートカット名で保存します。")
            }
            Section("普段の使い方") {
                Text("「Hey Siri、作業報告」のように保存した名前を呼び、聞き返されたら本文を答えます。送信先と本文を確認して送信します。")
                Text("別のアカウントへ切り替えた場合や、宛先が利用できなくなった場合は、ショートカットで宛先を選び直してください。")
            }
        }
        .navigationTitle("宛先を固定して使う")
        .navigationBarTitleDisplayMode(.inline)
    }
}
