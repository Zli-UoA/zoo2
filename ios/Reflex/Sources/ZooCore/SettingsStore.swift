import Foundation
import Observation

public enum AppearancePreference: String, Codable, CaseIterable, Sendable {
    public static let key = "zoo.appearance"
    case system, light, dark
}

public enum SiriPermission: String, Encodable, Sendable {
    case authorized, notDetermined, denied, restricted, unknown
}

@MainActor
public protocol PushSettings: AnyObject {
    var enabled: Bool { get }
    var registrationFailed: Bool { get }
    var status: String { get }
    var canSendTest: Bool { get }
    var sendingTest: Bool { get }
    var testStatus: String? { get }
    func enable() async
    func disable()
    func sendTest() async
}

@MainActor
public protocol MicrophoneTest: AnyObject {
    var running: Bool { get }
    var level: Float { get }
    var failure: String? { get }
    func start()
    func stop()
}

@MainActor @Observable
public final class SettingsStore {
    public struct State: Encodable {
        public let appearance: AppearancePreference
        public let homeVisible: Bool
        public let siri: SiriPermission
        public let requestingSiri: Bool
        public let enabling: Bool
        public let enabled: Bool
        public let status: String
        public let registrationFailed: Bool
        public let canSendTest: Bool
        public let sendingTest: Bool
        public let testStatus: String?
        public let microphoneRunning: Bool
        public let microphoneFailure: String?
    }

    public enum Action {
        case setAppearance(AppearancePreference)
        case setHomeVisible(Bool)
        case enablePush, disablePush, testPush
        case refreshSiri, authorizeSiri
        case startMicrophone, stopMicrophone
    }

    private var appearance: AppearancePreference
    private var homeVisible: Bool
    private let saveHomeVisibility: (Bool) -> Void
    private var siri: SiriPermission
    private var requestingSiri = false
    private var enabling = false
    private let save: (AppearancePreference) -> Void
    private let push: any PushSettings
    private let microphone: () -> (any MicrophoneTest)?
    private let canTest: () -> Bool
    private let permission: () -> SiriPermission
    private let authorize: () async -> Void

    public var state: State {
        State(appearance: appearance, homeVisible: homeVisible, siri: siri, requestingSiri: requestingSiri, enabling: enabling,
              enabled: push.enabled, status: push.status, registrationFailed: push.registrationFailed,
              canSendTest: push.canSendTest, sendingTest: push.sendingTest, testStatus: push.testStatus,
              microphoneRunning: microphone()?.running ?? false, microphoneFailure: microphone()?.failure)
    }

    public init(appearance: AppearancePreference, save: @escaping (AppearancePreference) -> Void,
                homeVisible: Bool, saveHomeVisibility: @escaping (Bool) -> Void,
                push: any PushSettings, microphone: @escaping () -> (any MicrophoneTest)?,
                canTest: @escaping () -> Bool, permission: @escaping () -> SiriPermission,
                authorize: @escaping () async -> Void) {
        self.appearance = appearance
        self.homeVisible = homeVisible
        self.saveHomeVisibility = saveHomeVisibility
        self.save = save
        self.push = push
        self.microphone = microphone
        self.canTest = canTest
        self.permission = permission
        siri = permission()
        self.authorize = authorize
    }

    public var canEnablePush: Bool { !enabling && (!push.enabled || push.registrationFailed) }
    public var canTestPush: Bool { push.canSendTest && !push.sendingTest }
    public var canAuthorizeSiri: Bool { !requestingSiri && permission() == .notDetermined }
    public var canStartMicrophone: Bool { canTest() && microphone()?.running == false }

    @discardableResult
    public func send(action: Action) -> Task<Void, Never>? {
        switch action {
        case .setAppearance(let value):
            appearance = value
            save(value)
        case .setHomeVisible(let visible):
            homeVisible = visible
            saveHomeVisibility(visible)
        case .enablePush:
            guard canEnablePush else { return nil }
            enabling = true
            return Task {
                await push.enable()
                enabling = false
            }
        case .disablePush: push.disable()
        case .testPush:
            guard canTestPush else { return nil }
            return Task { await push.sendTest() }
        case .refreshSiri: siri = permission()
        case .authorizeSiri:
            guard canAuthorizeSiri else { return nil }
            requestingSiri = true
            return Task {
                await authorize()
                siri = permission()
                requestingSiri = false
            }
        case .startMicrophone:
            if canStartMicrophone { microphone()?.start() }
        case .stopMicrophone: microphone()?.stop()
        }
        return nil
    }
}
