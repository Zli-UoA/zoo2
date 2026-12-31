import Foundation
import ZooCore

typealias HomeStore = ZooCore.HomeStore<HomePost>

extension ZooCore.HomeStore where Row == HomePost {
    convenience init(client: any HomeClient, userID: String, server: String, live: HomeLiveHub? = nil,
                     defaults: UserDefaults? = .standard, gateInterval: Duration = .seconds(5)) {
        let key = "zoo.home.timeline|\(server)|\(userID)"
        let timeline = defaults?.string(forKey: key).flatMap(HomeTimelineKind.init(rawValue:)) ?? .home
        self.init(timeline: timeline, live: live, gateInterval: gateInterval,
                  loadPage: client.homeTimeline, loadEntries: client.homeEntries,
                  saveSelection: { defaults?.set($0.rawValue, forKey: key) })
    }
}
