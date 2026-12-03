package com.dubusoft.toodo;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;

import com.google.crypto.tink.subtle.X25519;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import org.junit.Test;

/** Opens an envelope sealed by the server's TypeScript sealEnvelope (src/lib/push-gateway/envelope.ts). */
public class PushEnvelopeTest {

    private static final String DEVICE_PUBLIC = "B6N8vBQgk8i3VdwbEOhstCY3StFqqFPtC9_AsrhtHHw";
    private static final String ENVELOPE =
        "CPyyQxVZ62H92jNllBvGynhI6dmbLRQ1q0BT-qoG7DvCs0gfLNUjDjx21VfUGwKA32CxshaCi1fde6iGSKk6y5bbqmrKeB4qjt3gwys1YDpK" +
        "gcfRIc36F5IbQifxQVWYFjQ5bPhyRya2ZTvplZK43fP-Uw7hVxtn_n9M99sJBhNNria1dZ4quQ";
    private static final String PLAINTEXT =
        "{\"title\":\"Review the plan\",\"body\":\"Ana assigned you a task\",\"tag\":\"task-42\",\"taskId\":42}";

    /** A fixed, obviously non-secret scalar, so the vector holds no key material that looks like a real secret. */
    private static byte[] deviceScalar() {
        byte[] scalar = new byte[32];
        for (int i = 0; i < scalar.length; i++) scalar[i] = (byte) (i + 1);
        return scalar;
    }

    @Test
    public void opensTheServersEnvelope() {
        byte[] opened = PushEnvelope.open(deviceScalar(), PushEnvelope.base64urlDecode(ENVELOPE));
        assertArrayEquals(PLAINTEXT.getBytes(StandardCharsets.UTF_8), opened);
    }

    @Test
    public void refusesAChangedByte() {
        byte[] envelope = PushEnvelope.base64urlDecode(ENVELOPE);
        envelope[envelope.length - 1] ^= 1;
        assertNull(PushEnvelope.open(deviceScalar(), envelope));
    }

    @Test
    public void refusesAShortEnvelope() {
        assertNull(PushEnvelope.open(deviceScalar(), Arrays.copyOf(PushEnvelope.base64urlDecode(ENVELOPE), 47)));
    }

    @Test
    public void derivesTheRegisteredPublicKey() throws Exception {
        assertEquals(DEVICE_PUBLIC, PushEnvelope.base64urlEncode(X25519.publicFromPrivate(deviceScalar())));
    }
}
