import Foundation
import ZooCore

extension TypingUser: ChatTypingUser {}
typealias TypingStore = ChatTyping<TypingUser>

extension ChatTyping where User == TypingUser {
    convenience init(client: any TypingClient, channelID: String, userID: String,
                     pollInterval: Duration = .milliseconds(1500), idleTimeout: Duration = .seconds(3),
                     sendInterval: Duration = .seconds(2)) {
        self.init(userID: userID, read: { parent in
            try await client.typingUsers(channelID: channelID, parentID: parent)
        }, write: { parent, id, active in
            try await client.setTyping(channelID: channelID, parentID: parent, sessionID: id, active: active)
        }, pollInterval: pollInterval, idleTimeout: idleTimeout, sendInterval: sendInterval)
    }
}
