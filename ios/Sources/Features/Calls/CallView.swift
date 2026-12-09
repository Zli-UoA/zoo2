import AVFAudio
import SwiftUI
@preconcurrency import WebRTC

struct CallCountLabel: View {
    let count: Int

    var body: some View {
        Label("\(count)", systemImage: "headphones")
            .labelStyle(.titleAndIcon)
            .font(.subheadline.weight(.semibold))
            .monospacedDigit()
            .foregroundStyle(.green)
            .fixedSize()
            .accessibilityElement(children: .ignore)
    }
}

struct ChannelCallButton: View {
    let store: CallStore
    let channel: Channel

    var body: some View {
        let count = store.participantCount(in: channel.id)
        Button {
            if store.channel == nil { store.start(channel: channel) }
            else { store.showingCall = true }
        } label: {
            Group {
                if count > 0 { CallCountLabel(count: count) }
                else { Image(systemName: "headphones") }
            }
            .padding(.horizontal, count > 0 ? AppDesign.horizontalInset : 0)
            .frame(minWidth: AppDesign.minimumControlSize, minHeight: AppDesign.minimumControlSize)
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .disabled(store.channel != nil && store.channel?.id != channel.id)
        .fixedSize(horizontal: true, vertical: false)
        .accessibilityLabel("音声通話")
        .accessibilityValue(count > 0 ? "\(count)人が参加中" : "")
        .accessibilityIdentifier("start-call")
    }
}

struct CallBanner: View {
    let workspace: WorkspaceStore
    @State private var joinTask: Task<Void, Never>?
    @State private var joinID = UUID()
    @State private var joining = false
    @State private var declining = false
    private var calls: CallStore { workspace.calls }
    var body: some View {
        VStack(spacing: 0) {
            if let channel = calls.channel {
                Button { calls.showingCall = true } label: {
                    HStack(spacing: AppDesign.spacing) {
                        Image(systemName: calls.muted ? "mic.slash.fill" : "headphones")
                        Text("\(workspace.name(for: channel))・\(calls.connectionStatus)")
                        Spacer()
                        Image(systemName: "chevron.right")
                    }
                    .font(.callout)
                    .padding(.horizontal, AppDesign.horizontalInset)
                    .frame(minHeight: AppDesign.minimumControlSize)
                    .contentShape(Capsule())
                    .glassEffect(.regular.interactive(), in: Capsule())
                }
                .buttonStyle(.plain)
                .padding(.horizontal, AppDesign.horizontalInset).padding(.vertical, 4)
                .accessibilityIdentifier("active-call")
            } else if !calls.invitations.isEmpty {
                TimelineView(.periodic(from: .now, by: 1)) { context in
                    if let invite = calls.invitations.first(where: {
                        (ZooDate.parse($0.expires_at) ?? .distantPast) > context.date &&
                        (workspace.systemCalls?.canPresentInvitation($0, at: context.date) ?? true)
                    }) {
                        HStack(spacing: AppDesign.spacing) {
                            Label("\(workspace.people[invite.inviter_id]?.name ?? "メンバー")から通話", systemImage: "phone.fill")
                            Spacer()
                            Button("拒否") {
                                joinID = UUID()
                                joinTask?.cancel()
                                joining = false
                                if workspace.systemCalls?.decline(invite) != true {
                                    declining = true
                                    Task { await calls.decline(invite); declining = false }
                                }
                            }.disabled(declining).buttonStyle(.glass).accessibilityIdentifier("incoming-call-decline")
                            Button("参加") {
                                if workspace.systemCalls?.answer(invite) == true { return }
                                let operation = UUID()
                                joinID = operation
                                joining = true
                                joinTask = Task {
                                    defer { if joinID == operation { joining = false; joinTask = nil } }
                                    do {
                                        let channel = try await workspace.client.channel(id: invite.channel_id)
                                        try Task.checkCancellation()
                                        guard joinID == operation, calls.invitations.contains(where: { $0.id == invite.id }),
                                              (ZooDate.parse(invite.expires_at) ?? .distantPast) > .now else { return }
                                        calls.start(channel: channel, invitationID: invite.id)
                                    } catch { if !Task.isCancelled { workspace.report(error) } }
                                }
                            }.disabled(joining || declining).buttonStyle(.glassProminent)
                                .tint(AppDesign.primary).foregroundStyle(AppDesign.primaryForeground)
                                .accessibilityIdentifier("incoming-call-answer")
                        }
                        .font(.callout).padding(AppDesign.horizontalInset)
                        .glassEffect(.regular, in: RoundedRectangle(cornerRadius: AppDesign.cornerRadius))
                        .padding(.horizontal, AppDesign.horizontalInset).padding(.vertical, 4)
                    }
                }
            }
        }
        .onDisappear { joinID = UUID(); joinTask?.cancel(); joinTask = nil; joining = false }
    }
}

struct CallView: View {
    @Bindable var store: CallStore
    let workspace: WorkspaceStore
    @Environment(\.dismiss) private var dismiss
    @State private var invitingChannel: Channel?

    var body: some View {
        NavigationStack {
            AppForm {
                if let channel = store.channel {
                    let tiles = store.videoTiles
                    if !tiles.isEmpty {
                        // 映像があるときは、映像の面を上に広く取る（Android と同じ）。
                        Section {
                            CallVideoStage(tiles: tiles, mirrorsOwn: store.cameraFront, changingCamera: store.changingCamera, switchCamera: store.cameraSwitchable ? {
                                // 開始・切り替え・停止の途中は何もしない（Android と同じ）。
                                if !store.changingCamera { store.switchCamera() }
                            } : nil)
                                .containerRelativeFrame(.vertical) { length, _ in length * 0.5 }
                                .listRowInsets(EdgeInsets())
                        }
                    }
                    Section {
                        Label(workspace.name(for: channel), systemImage: "headphones").font(.headline)
                        Text(store.connectionStatus).accessibilityIdentifier("call-connection-status")
                        if !store.ready { ProgressView() }
                        else if store.participants.count <= 1 { Text("ほかのメンバーの参加を待っています。") }
                        Text("ほかのアプリを開いても通話を続けられます。").font(.caption).foregroundStyle(.secondary)
                    }
                    Section("参加者（\(store.participants.count)人）") {
                        ForEach(store.participants) { person in
                            HStack(spacing: AppDesign.spacing) {
                                AvatarView(name: person.name, url: workspace.people[person.user_id]?.avatarURL)
                                Text(person.name)
                                if let state = store.peerStates[person.id], state != .connected {
                                    Text(state.label).font(.caption).foregroundStyle(.secondary)
                                }
                                Spacer()
                                if person.is_muted { Image(systemName: "mic.slash.fill").accessibilityLabel("ミュート中") }
                            }
                        }
                    }
                    if !channel.is_dm {
                        Section("招待") {
                            Button("メンバーを招待", systemImage: "person.badge.plus") { invitingChannel = channel }
                                .disabled(!store.ready).accessibilityIdentifier("call-invite")
                            TimelineView(.periodic(from: .now, by: 1)) { context in
                                ForEach(store.pendingOutgoing(at: context.date)) { invitation in
                                    HStack(spacing: AppDesign.spacing) {
                                        Text("\(workspace.people[invitation.invitee_id]?.name ?? "メンバー")さんを呼び出し中…")
                                        Spacer()
                                        Button("取り消す") { Task { await store.cancelInvitation(invitation) } }
                                            .disabled(!store.ready || store.cancellingInvitations.contains(invitation.id))
                                            .accessibilityIdentifier("call-cancel-\(invitation.invitee_id)")
                                    }
                                }
                            }
                            if let notice = store.invitationNotice { Text(notice).foregroundStyle(.secondary) }
                            if let error = store.invitationError { Text(error).foregroundStyle(.red) }
                        }
                    }
                    Section {
                        // 並びは Android と同じく スピーカー・カメラ・ミュート（ミュートは最後）。切り替えは自分の映像の右上に置く。
                        let showsCamera = store.channel != nil && store.ready && (store.roomMode == "sfu" || store.videoAvailable)
                        Button(store.speakerEnabled ? "スピーカーをオフ" : "スピーカーをオン", systemImage: "speaker.wave.2") { store.toggleSpeaker() }
                            .disabled(!store.ready)
                        if showsCamera {
                            Button(store.cameraOn || store.changingCamera ? "カメラをオフにする" : "カメラをオンにする",
                                   systemImage: store.cameraOn ? "video.slash" : "video") { store.toggleCamera() }
                                .disabled(!store.videoAvailable).accessibilityIdentifier("call-camera")
                        }
                        Button(store.muted ? "ミュートを解除" : "ミュート", systemImage: store.muted ? "mic.slash" : "mic") { store.toggleMute() }
                            .disabled(!store.ready || store.changingMute).accessibilityIdentifier("call-mute")
                        if showsCamera {
                            if store.roomMode == "sfu" {
                                Text("大人数の通話では映像を使えません").font(.caption).foregroundStyle(.secondary)
                            }
                            if let error = store.cameraError {
                                Text(error).font(.caption).foregroundStyle(.red).accessibilityIdentifier("call-camera-error")
                            }
                        }
                        Button("通話を終了", systemImage: "phone.down.fill", role: .destructive) { store.finish(); dismiss() }
                            .accessibilityIdentifier("call-end")
                    }
                    CallDiagnosticsSection(store: store)
                } else if store.error == nil { Text("通話は終了しました。") }
                if let error = store.error { Text(error).foregroundStyle(.red).accessibilityIdentifier("call-error") }
                if store.retryChannel != nil {
                    Button("再接続", systemImage: "arrow.clockwise") { store.retry() }
                        .accessibilityIdentifier("call-retry")
                }
            }
            .navigationTitle("音声通話").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { AppCloseButton { dismiss() } }
                // 自分のタイルが小さくて右上のボタンを押しにくい画面でも切り替えられるよう、メニューにも置く（Android と同じ）。
                if store.cameraSwitchable, !store.changingCamera {
                    ToolbarItem(placement: .primaryAction) {
                        Menu {
                            Button("前面と背面のカメラを切り替える", systemImage: "arrow.triangle.2.circlepath.camera") { store.switchCamera() }
                                .accessibilityIdentifier("call-menu-camera-switch")
                        } label: {
                            Label("通話のメニュー", systemImage: "ellipsis.circle")
                        }
                        .accessibilityIdentifier("call-menu")
                    }
                }
            }
            .sheet(item: $invitingChannel) { channel in
                CallInviteView(store: store, workspace: workspace, channel: channel)
            }
            .onChange(of: store.ready) { _, ready in if !ready { invitingChannel = nil } }
        }
    }
}

/// 映像タイルを並べる。1 枚なら 1 列、4 枚までなら 2 列、それより多ければ 3 列。
private struct CallVideoStage: View {
    let tiles: [CallVideoTile]
    let mirrorsOwn: Bool
    /// カメラの開始・切り替えの途中。切り替えのボタンを無効にする（VoiceOver にも伝わる）。
    let changingCamera: Bool
    /// 自分の映像の右上に出す、前面と背面の切り替え。nil なら出さない（カメラが 1 台だけ）。
    let switchCamera: (() -> Void)?

    var body: some View {
        GeometryReader { proxy in
            let columns = tiles.count <= 1 ? 1 : tiles.count <= 4 ? 2 : 3
            let rows = max(1, (tiles.count + columns - 1) / columns)
            let spacing: CGFloat = 4
            let width = (proxy.size.width - spacing * CGFloat(columns - 1)) / CGFloat(columns)
            let height = (proxy.size.height - spacing * CGFloat(rows - 1)) / CGFloat(rows)
            LazyVGrid(columns: Array(repeating: GridItem(.fixed(width), spacing: spacing), count: columns), spacing: spacing) {
                ForEach(tiles) { tile in
                    CallVideoTileView(tile: tile, mirrored: tile.kind == .own && mirrorsOwn, changingCamera: changingCamera, switchCamera: tile.kind == .own ? switchCamera : nil)
                        .frame(width: width, height: height)
                }
            }
        }
        .background(.black)
        .accessibilityElement(children: .contain)
        .accessibilityLabel("映像")
        .accessibilityIdentifier("call-video-stage")
    }
}

private struct CallVideoTileView: View {
    let tile: CallVideoTile
    let mirrored: Bool
    let changingCamera: Bool
    let switchCamera: (() -> Void)?

    var body: some View {
        CallVideoRenderer(track: tile.track, fit: tile.kind == .screen)
            .scaleEffect(x: mirrored ? -1 : 1, y: 1)
            .background(.black)
            .clipShape(RoundedRectangle(cornerRadius: 6))
            .overlay(alignment: .bottomLeading) {
                VStack(alignment: .leading, spacing: 2) {
                    if let note = tile.note {
                        Text(note).font(.caption2).accessibilityIdentifier("call-video-quality")
                    }
                    Text(tile.name).font(.caption.weight(.semibold)).lineLimit(1)
                }
                .foregroundStyle(.white)
                .padding(.horizontal, 6).padding(.vertical, 3)
                .background(.black.opacity(0.55), in: RoundedRectangle(cornerRadius: 4))
                .padding(4)
            }
            .accessibilityElement(children: .combine)
            .accessibilityIdentifier("call-video-\(tile.id)")
            .overlay(alignment: .topTrailing) {
                if let switchCamera {
                    Button(action: switchCamera) {
                        Image(systemName: "arrow.triangle.2.circlepath.camera")
                            .font(.system(size: 20))
                            .foregroundStyle(.white)
                            .frame(width: 36, height: 36)
                            .background(.black.opacity(0.55), in: Circle())
                            .frame(width: 44, height: 44)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .disabled(changingCamera)
                    .opacity(changingCamera ? 0.5 : 1)
                    .accessibilityLabel("前面と背面のカメラを切り替える")
                    .accessibilityIdentifier("call-camera-switch")
                }
            }
    }
}

/// WebRTC の映像を Metal で描く。トラックが変わったら描画先を付け替える。
private struct CallVideoRenderer: UIViewRepresentable {
    let track: RTCVideoTrack
    let fit: Bool

    final class Coordinator {
        var track: RTCVideoTrack?
    }

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeUIView(context: Context) -> RTCMTLVideoView {
        let view = RTCMTLVideoView(frame: .zero)
        view.videoContentMode = fit ? .scaleAspectFit : .scaleAspectFill
        view.clipsToBounds = true
        track.add(view)
        context.coordinator.track = track
        return view
    }

    func updateUIView(_ view: RTCMTLVideoView, context: Context) {
        view.videoContentMode = fit ? .scaleAspectFit : .scaleAspectFill
        // receiver.track は読むたびに別のインスタンスを返すので、isEqual で比べる。
        // 外すときは、付けたときのインスタンスで外す（インスタンスごとに描画先を持つため）。
        guard context.coordinator.track != track else { return }
        context.coordinator.track?.remove(view)
        track.add(view)
        context.coordinator.track = track
    }

    static func dismantleUIView(_ view: RTCMTLVideoView, coordinator: Coordinator) {
        coordinator.track?.remove(view)
        coordinator.track = nil
    }
}

private struct CallDiagnosticsSection: View {
    let store: CallStore
    @State private var expanded = false

    var body: some View {
        Section {
            DisclosureGroup("通話の通信状況", isExpanded: $expanded) {
                if expanded {
                    VStack(alignment: .leading, spacing: 12) {
                        VStack(alignment: .leading, spacing: 4) {
                            Text("自分").bold()
                            CallDiagnosticsRow(label: "接続状態", value: store.connectionStatus, id: "call-diagnostics-state")
                            CallDiagnosticsRow(label: "ミュート", value: store.muted ? "あり" : "なし", id: "call-diagnostics-muted")
                            // マイクのデバイス名は表示しない。トラックの状態だけを出す。
                            CallDiagnosticsRow(label: "マイク", value: store.microphoneState ?? "-", id: "call-diagnostics-mic")
                        }
                        VStack(alignment: .leading, spacing: 4) {
                            Text("サーバー").bold()
                            CallDiagnosticsRow(label: "通話サーバー", value: store.ready ? "接続済み" : "未接続", id: "call-diagnostics-server")
                            TimelineView(.periodic(from: .now, by: 1)) { context in
                                CallDiagnosticsRow(label: "最終 heartbeat",
                                                   value: CallDiagnosticsFormat.heartbeat(lastSuccess: store.lastHeartbeatAt, now: context.date),
                                                   id: "call-diagnostics-heartbeat")
                            }
                            CallDiagnosticsRow(label: "失敗回数", value: "\(store.heartbeatFailures)", id: "call-diagnostics-heartbeat-failures")
                            CallDiagnosticsRow(label: "ICE サーバー",
                                               value: store.iceServerKinds.isEmpty ? "-" : store.iceServerKinds.joined(separator: ", "),
                                               id: "call-diagnostics-ice")
                        }
                        VStack(alignment: .leading, spacing: 8) {
                            Text("参加者との通信").bold()
                            if store.diagnostics.isEmpty {
                                Text("接続中の参加者はいません").foregroundStyle(.secondary)
                                    .accessibilityIdentifier("call-diagnostics-no-peers")
                            }
                            ForEach(store.diagnostics) { peer in
                                CallPeerDiagnosticsView(
                                    name: store.participants.first { $0.id == peer.id }?.name ?? "参加者", peer: peer)
                            }
                        }
                    }
                    .accessibilityElement(children: .contain)
                    .font(.caption)
                    .task {
                        // 通信状況を開いている間だけ統計を取得し、閉じたら停止する。
                        while !Task.isCancelled {
                            await store.refreshDiagnostics()
                            do { try await Task.sleep(for: .seconds(2)) } catch { return }
                        }
                    }
                }
            }
            .accessibilityIdentifier("call-diagnostics")
        }
    }
}

private struct CallDiagnosticsRow: View {
    let label: String
    let value: String
    var id: String?

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 12) {
            Text(label).foregroundStyle(.secondary)
            Spacer(minLength: 0)
            Text(value).fontWeight(.medium).lineLimit(1).truncationMode(.tail)
                .accessibilityIdentifier(id ?? "")
        }
    }
}

private struct CallPeerDiagnosticsView: View {
    let name: String
    let peer: CallPeerDiagnostics

    private var qualityColor: Color {
        switch peer.stats.quality {
        case .good: .green
        case .fair: .orange
        case .poor: .red
        case .unknown: .secondary.opacity(0.4)
        }
    }

    var body: some View {
        let stats = peer.stats
        VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: 8) {
                Circle().fill(qualityColor).frame(width: 8, height: 8).accessibilityHidden(true)
                Text(name).fontWeight(.medium).lineLimit(1)
                Spacer(minLength: 0)
                Text(stats.quality.label).foregroundStyle(.secondary)
                    .accessibilityIdentifier("call-diagnostics-peer-quality-\(peer.id)")
            }
            CallDiagnosticsRow(label: "接続状態", value: "\(peer.state.label) / \(peer.iceState)")
            CallDiagnosticsRow(label: "経路", value: stats.candidateType ?? "-")
            CallDiagnosticsRow(label: "遅延", value: CallDiagnosticsFormat.ms(stats.rttMs))
            CallDiagnosticsRow(label: "パケットロス", value: CallDiagnosticsFormat.percent(stats.lossRatio))
            CallDiagnosticsRow(label: "ジッタ", value: CallDiagnosticsFormat.ms(stats.jitterMs))
            CallDiagnosticsRow(label: "受信", value: CallDiagnosticsFormat.kbps(stats.inboundKbps))
            CallDiagnosticsRow(label: "送信", value: CallDiagnosticsFormat.kbps(stats.outboundKbps))
        }
        .padding(8)
        .overlay(RoundedRectangle(cornerRadius: 6).stroke(.secondary.opacity(0.25)))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("call-diagnostics-peer-\(peer.id)")
    }
}

private struct CallInviteView: View {
    let store: CallStore
    let workspace: WorkspaceStore
    let channel: Channel
    @Environment(\.dismiss) private var dismiss
    @State private var selected: Set<String> = []

    var body: some View {
        NavigationStack {
            TimelineView(.periodic(from: .now, by: 1)) { context in
                let members = workspace.channelMembers[channel.id] ?? []
                let candidates = store.invitationCandidates(members: members, at: context.date)
                let chosen = selected.intersection(candidates.map(\.id))
                let slots = store.invitationSlots(at: context.date)
                AppList {
                    Section {
                        Text("\(channel.channel_name)の通話に招待します。")
                        Text(slots == 0 ? "通話は満員です。" : "あと\(slots)人まで招待できます。")
                            .foregroundStyle(.secondary)
                    }
                    Section("メンバー") {
                        if let error = workspace.memberErrors[channel.id] {
                            Text(error).foregroundStyle(.red)
                            Button("再読み込み") { Task { await workspace.loadMembers(channelID: channel.id) } }
                        } else if workspace.channelMembers[channel.id] == nil {
                            ProgressView("メンバーを読み込み中…").frame(maxWidth: .infinity)
                        } else if candidates.isEmpty {
                            Text("招待できるメンバーはいません。")
                        } else {
                            ForEach(candidates) { person in
                                Button {
                                    if selected.contains(person.id) { selected.remove(person.id) }
                                    else { selected.insert(person.id) }
                                } label: {
                                    HStack(spacing: AppDesign.spacing) {
                                        PersonRow(person: person)
                                        Spacer()
                                        Image(systemName: chosen.contains(person.id) ? "checkmark.circle.fill" : "circle")
                                    }.contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                                .disabled(store.inviting || (!chosen.contains(person.id) && chosen.count >= slots))
                                .accessibilityLabel(person.name)
                                .accessibilityValue(chosen.contains(person.id) ? "選択済み" : "未選択")
                                .accessibilityIdentifier("call-invite-member-\(person.id)")
                            }
                        }
                    }
                    if let error = store.invitationError {
                        Section { Text(error).foregroundStyle(.red).accessibilityIdentifier("call-invite-error") }
                    }
                }
                .onChange(of: candidates.map(\.id)) { _, ids in selected.formIntersection(ids) }
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        AppCloseButton { dismiss() }.accessibilityIdentifier("call-invite-close")
                    }
                    ToolbarItem(placement: .confirmationAction) {
                        Button(store.inviting ? "送信中…" : "招待する") {
                            Task {
                                if await store.invite(userIDs: chosen, members: members, channelID: channel.id) { dismiss() }
                            }
                        }
                        .disabled(!store.ready || store.inviting || chosen.isEmpty || chosen.count > slots || workspace.memberErrors[channel.id] != nil)
                        .accessibilityIdentifier("call-send-invitations")
                    }
                }
            }
            .navigationTitle("メンバーを招待").navigationBarTitleDisplayMode(.inline)
            .task { await workspace.loadMembers(channelID: channel.id) }
        }
    }
}
