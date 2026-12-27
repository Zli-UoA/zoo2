import ZooCore

typealias ChannelNotifications = ZooCore.ChannelNotifications

extension ChannelNotifications {
    convenience init(client: any ChatClient, userID: String) {
        self.init(userID: userID, fetch: client.channelNotificationSettings, write: { id, level in
            let result = try await client.setChannelNotificationSettings(id: id, level: level)
            return (result.data, result.txid)
        }, observe: client.observeChannelNotificationSettings)
    }
}
