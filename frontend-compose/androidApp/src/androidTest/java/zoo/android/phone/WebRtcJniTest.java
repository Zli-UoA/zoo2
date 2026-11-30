package zoo.android.phone;

import android.app.Activity;
import android.app.Instrumentation;
import android.content.Context;
import android.os.Bundle;
import android.util.Log;

import org.webrtc.DataChannel;
import org.webrtc.IceCandidate;
import org.webrtc.MediaStream;
import org.webrtc.PeerConnection;
import org.webrtc.PeerConnectionFactory;
import org.webrtc.RTCStatsReport;

import java.util.Collections;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

/** Uses only the platform runner because the app under test has been shrunk by R8. */
public class WebRtcJniTest extends Instrumentation {
    private static final int TEST_STARTED = 1;
    private static final int TEST_PASSED = 0;
    private static final int TEST_FAILED = -2;

    @Override public void onCreate(Bundle arguments) {
        super.onCreate(arguments);
        start();
    }

    @Override public void onStart() {
        Bundle test = new Bundle();
        test.putString("class", WebRtcJniTest.class.getName());
        test.putString("test", "verifyNativeStatistics");
        test.putInt("numtests", 1);
        test.putInt("current", 1);
        sendStatus(TEST_STARTED, test);

        Bundle result = new Bundle();
        try {
            verifyNativeStatistics(getTargetContext());
        } catch (Exception | AssertionError | LinkageError failure) {
            String stack = Log.getStackTraceString(failure);
            test.putString("stack", stack);
            sendStatus(TEST_FAILED, test);
            result.putString("stream", "\n" + stack + "\n");
            finish(Activity.RESULT_CANCELED, result);
            return;
        }
        sendStatus(TEST_PASSED, test);
        result.putString("stream", "\nWebRTC JNI statistics callback delivered\n");
        finish(Activity.RESULT_OK, result);
    }

    private static void verifyNativeStatistics(Context context) throws InterruptedException {
        PeerConnectionFactory.initialize(
                PeerConnectionFactory.InitializationOptions.builder(context).createInitializationOptions());
        PeerConnectionFactory factory = PeerConnectionFactory.builder().createPeerConnectionFactory();
        try {
            PeerConnection connection = factory.createPeerConnection(
                    new PeerConnection.RTCConfiguration(Collections.emptyList()), new PeerObserver());
            if (connection == null) throw new AssertionError("WebRTC could not create a peer connection");
            try {
                AtomicReference<RTCStatsReport> result = new AtomicReference<>();
                CountDownLatch delivered = new CountDownLatch(1);
                connection.getStats(report -> {
                    result.set(report);
                    delivered.countDown();
                });
                if (!delivered.await(10, TimeUnit.SECONDS)) {
                    throw new AssertionError("WebRTC did not deliver statistics");
                }
                if (result.get().getStatsMap().isEmpty()) {
                    throw new AssertionError("WebRTC delivered an empty statistics report");
                }
            } finally {
                connection.dispose();
            }
        } finally {
            factory.dispose();
        }
    }

    private static final class PeerObserver implements PeerConnection.Observer {
        @Override public void onSignalingChange(PeerConnection.SignalingState state) {}
        @Override public void onIceConnectionChange(PeerConnection.IceConnectionState state) {}
        @Override public void onIceConnectionReceivingChange(boolean receiving) {}
        @Override public void onIceGatheringChange(PeerConnection.IceGatheringState state) {}
        @Override public void onIceCandidate(IceCandidate candidate) {}
        @Override public void onIceCandidatesRemoved(IceCandidate[] candidates) {}
        @Override public void onAddStream(MediaStream stream) {}
        @Override public void onRemoveStream(MediaStream stream) {}
        @Override public void onDataChannel(DataChannel channel) {}
        @Override public void onRenegotiationNeeded() {}
    }
}
