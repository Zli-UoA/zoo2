package zoo.android.phone;

import android.content.Context;

import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;

import org.junit.Test;
import org.junit.runner.RunWith;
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

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertTrue;

@RunWith(AndroidJUnit4.class)
public class WebRtcJniTest {
    @Test
    public void nativeStatisticsAreDeliveredFromThePackagedApp() throws Exception {
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        PeerConnectionFactory.initialize(
                PeerConnectionFactory.InitializationOptions.builder(context).createInitializationOptions());
        PeerConnectionFactory factory = PeerConnectionFactory.builder().createPeerConnectionFactory();
        try {
            PeerConnection connection = factory.createPeerConnection(
                    new PeerConnection.RTCConfiguration(Collections.emptyList()), new PeerObserver());
            assertNotNull(connection);
            try {
                AtomicReference<RTCStatsReport> result = new AtomicReference<>();
                CountDownLatch delivered = new CountDownLatch(1);
                connection.getStats(report -> {
                    result.set(report);
                    delivered.countDown();
                });
                assertTrue("WebRTC did not deliver statistics", delivered.await(10, TimeUnit.SECONDS));
                assertFalse(result.get().getStatsMap().isEmpty());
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
