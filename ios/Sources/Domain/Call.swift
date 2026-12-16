import Foundation

struct ActiveCallSummary: Decodable, Sendable {
    let channel_id: String
    let participant_count: Int
}

struct CallParticipant: Decodable, Identifiable, Sendable {
    let session_id: String
    let user_id: String
    let user_name: String
    let display_name: String
    let is_muted: Bool
    /// mesh の部屋で映像を送受信できると申告した（`?video=1`）。古いサーバーは送らない。
    var video_capable = false
    var is_video_on = false
    var is_screen_sharing = false
    var id: String { session_id }
    var name: String { display_name.isEmpty ? user_name : display_name }

    init(session_id: String, user_id: String, user_name: String, display_name: String, is_muted: Bool,
         video_capable: Bool = false, is_video_on: Bool = false, is_screen_sharing: Bool = false) {
        self.session_id = session_id; self.user_id = user_id; self.user_name = user_name
        self.display_name = display_name; self.is_muted = is_muted
        self.video_capable = video_capable; self.is_video_on = is_video_on; self.is_screen_sharing = is_screen_sharing
    }

    private enum CodingKeys: String, CodingKey {
        case session_id, user_id, user_name, display_name, is_muted, video_capable, is_video_on, is_screen_sharing
    }

    init(from decoder: any Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        session_id = try values.decode(String.self, forKey: .session_id)
        user_id = try values.decode(String.self, forKey: .user_id)
        user_name = try values.decode(String.self, forKey: .user_name)
        display_name = try values.decode(String.self, forKey: .display_name)
        is_muted = try values.decode(Bool.self, forKey: .is_muted)
        video_capable = try values.decodeIfPresent(Bool.self, forKey: .video_capable) ?? false
        is_video_on = try values.decodeIfPresent(Bool.self, forKey: .is_video_on) ?? false
        is_screen_sharing = try values.decodeIfPresent(Bool.self, forKey: .is_screen_sharing) ?? false
    }
}

struct CallICEServer: Decodable, Sendable {
    let urls: [String]
    let username: String?
    let credential: String?
    private enum CodingKeys: String, CodingKey { case urls, username, credential }
    init(from decoder: any Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        if let url = try? values.decode(String.self, forKey: .urls) { urls = [url] }
        else { urls = try values.decode([String].self, forKey: .urls) }
        username = try values.decodeIfPresent(String.self, forKey: .username)
        credential = try values.decodeIfPresent(String.self, forKey: .credential)
    }
}

struct CallRoom: Decodable, Sendable {
    let participants: [CallParticipant]
    let max_participants: Int
    let ice_servers: [CallICEServer]
    /// `mesh` または `sfu`。古いサーバーは送らない（mesh とみなす）。
    var mode: String? = nil
}

struct CallSignal: Codable, Equatable, Sendable {
    struct Candidate: Codable, Equatable, Sendable {
        let candidate: String
        let sdpMid: String?
        let sdpMLineIndex: Int32?
    }
    let type: String
    var sdp: String? = nil
    var candidate: Candidate? = nil
    var signal_id: String? = nil
    /// 映像に対応した相手どうしの offer・answer は、SDP を圧縮して送る（docs/calls.md「ビデオと画面共有」）。
    var z: String? = nil
    /// 映像付きの offer に添える、camera・screen の transceiver の mid。
    var mids: CallVideoMids? = nil
    /// `video_pause`: 受信側が増やし続ける番号と、止めてもらう種類（docs/calls.md「受信側からの停止の依頼」）。
    var seq: Int? = nil
    var camera: Bool? = nil
    var screen: Bool? = nil

    func json() throws -> JSONValue {
        let data = try JSONEncoder().encode(self)
        guard data.count <= CallSdpPacking.maxSignalBytes else { throw ZooError.rejected(413, "通話シグナルが上限を超えました。") }
        return try JSONDecoder().decode(JSONValue.self, from: data)
    }

    /// 送信時に付ける `signal_id` の分を見込んで、上限に収まるか。
    var fitsSignalLimit: Bool {
        guard let data = try? JSONEncoder().encode(self) else { return false }
        return data.count + 64 <= CallSdpPacking.maxSignalBytes
    }
}

extension CallSignal {
    private enum CodingKeys: String, CodingKey { case type, sdp, candidate, signal_id, z, mids, seq, camera, screen }

    init(from decoder: any Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        type = try values.decode(String.self, forKey: .type)
        sdp = try values.decodeIfPresent(String.self, forKey: .sdp)
        candidate = try values.decodeIfPresent(Candidate.self, forKey: .candidate)
        signal_id = try values.decodeIfPresent(String.self, forKey: .signal_id)
        z = try? values.decodeIfPresent(String.self, forKey: .z)
        // 形の違う mids は映像なしのオファーとして扱い、通話のイベントを止めない。
        mids = (try? values.decodeIfPresent(CallVideoMids.self, forKey: .mids)).flatMap { $0?.isValid == true ? $0 : nil }
        seq = (try? values.decodeIfPresent(Int.self, forKey: .seq)) ?? nil
        camera = (try? values.decodeIfPresent(Bool.self, forKey: .camera)) ?? nil
        screen = (try? values.decodeIfPresent(Bool.self, forKey: .screen)) ?? nil
    }
}

enum CallEvent: Sendable {
    case room(CallRoom)
    case joined(CallParticipant)
    case updated(CallParticipant)
    case left(String)
    case signal(String, CallSignal)
    /// 部屋の方式が変わった（`mesh` / `sfu`）。SFU の部屋では映像を送らない。
    case modeChanged(String)

    static func decode(name: String, data: Data) throws -> Self? {
        struct Participant: Decodable { let participant: CallParticipant }
        struct Left: Decodable { let session_id: String }
        struct Signal: Decodable { let from_session_id: String; let signal: CallSignal }
        struct Mode: Decodable { let mode: String }
        let decoder = JSONDecoder()
        switch name {
        case "room_state": return .room(try decoder.decode(CallRoom.self, from: data))
        case "participant_joined": return .joined(try decoder.decode(Participant.self, from: data).participant)
        case "participant_updated": return .updated(try decoder.decode(Participant.self, from: data).participant)
        case "participant_left": return .left(try decoder.decode(Left.self, from: data).session_id)
        case "signal":
            let value = try decoder.decode(Signal.self, from: data)
            return .signal(value.from_session_id, value.signal)
        case "mode_changed": return .modeChanged(try decoder.decode(Mode.self, from: data).mode)
        default: return nil
        }
    }
}

struct CallInvitation: Decodable, Identifiable, Sendable {
    static let unsupportedRoomMessage = "この大人数の通話にはWeb版またはAndroid版から参加してください。"
    let id: String
    let channel_id: String
    let inviter_id: String
    let invitee_id: String
    let status: String
    let expires_at: String
}

struct CreatedCallInvitation: Decodable, Sendable {
    let id: String
    let invitee_id: String
}

// SSE の改行区切りを独立させ、分割受信や複数 data 行でも同じイベントに復元する。
struct CallEventParser {
    private var name = ""
    private var data: [String] = []
    private var byteCount = 0

    mutating func feed(_ line: String) throws -> CallEvent? {
        if line.isEmpty {
            defer { name = ""; data = []; byteCount = 0 }
            guard !data.isEmpty else { return nil }
            return try CallEvent.decode(name: name, data: Data(data.joined(separator: "\n").utf8))
        }
        byteCount += line.utf8.count
        guard byteCount <= 65_536 else { throw ZooError.invalidResponse }
        if line.hasPrefix("event:") { name = String(line.dropFirst(6)).trimmingCharacters(in: .whitespaces) }
        if line.hasPrefix("data:") {
            let value = line.dropFirst(5)
            data.append(String(value.hasPrefix(" ") ? value.dropFirst() : value))
        }
        return nil
    }
}
