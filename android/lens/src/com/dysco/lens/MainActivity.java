package com.dysco.lens;

import android.Manifest;
import android.app.Activity;
import android.content.Context;
import android.content.pm.PackageManager;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.SurfaceTexture;
import android.hardware.Camera;
import android.media.AudioFormat;
import android.media.AudioRecord;
import android.media.AudioTrack;
import android.media.MediaRecorder;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.view.Gravity;
import android.view.TextureView;
import android.view.View;
import android.view.WindowManager;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;

import java.io.ByteArrayOutputStream;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;

public class MainActivity extends Activity implements TextureView.SurfaceTextureListener {
    private static final int REQ_PERMS = 7;
    private static final int SAMPLE_RATE = 16000;

    private TextureView textureView;
    private WaveformView waveform;
    private TextView status;
    private Button camBtn, micBtn, flipBtn, loopBtn;
    private LinearLayout controls;

    private Camera camera;
    private int camId = 0;
    private int camCount = 0;
    private boolean camMode = true;

    private volatile Thread micThread;
    private volatile Thread loopThread;
    private volatile AudioRecord activeMicRecord;
    private volatile AudioRecord activeLoopRecord;
    private volatile boolean loopRunning;
    private final AtomicBoolean micRunning = new AtomicBoolean(false);
    private final AtomicInteger micLevel = new AtomicInteger(0);
    private final Handler ui = new Handler(Looper.getMainLooper());

    @Override protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        buildUi();
        if (!hasPerms()) requestPermissions(new String[] {
            Manifest.permission.CAMERA, Manifest.permission.RECORD_AUDIO
        }, REQ_PERMS);
        else onReady();
    }

    private boolean hasPerms() {
        return checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED
            && checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED;
    }

    @Override public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == REQ_PERMS) onReady();
    }

    private void onReady() {
        camCount = Camera.getNumberOfCameras();
        if (camCount > 1) camId = 1; // prefer front by default (usual video-call camera)
        if (camCount == 0) camId = 0;
        updateButtons();
        if (textureView.isAvailable() && hasPerms() && camMode) openCamera();
    }

    private void buildUi() {
        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(Color.BLACK);

        textureView = new TextureView(this);
        textureView.setSurfaceTextureListener(this);
        root.addView(textureView, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));

        waveform = new WaveformView(this);
        waveform.setVisibility(View.GONE);
        root.addView(waveform, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));

        LinearLayout overlay = new LinearLayout(this);
        overlay.setOrientation(LinearLayout.VERTICAL);
        overlay.setPadding(dp(14), dp(34), dp(14), dp(12));
        overlay.setBackgroundColor(0x66000000);
        FrameLayout.LayoutParams topLp = new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.WRAP_CONTENT);
        overlay.setLayoutParams(topLp);

        status = new TextView(this);
        status.setTextColor(Color.WHITE);
        status.setTextSize(13);
        status.setShadowLayer(4, 0, 2, Color.BLACK);
        overlay.addView(status);

        FrameLayout.LayoutParams overlayWrap = new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT);
        FrameLayout layer = new FrameLayout(this);
        layer.addView(overlay, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.WRAP_CONTENT));
        root.addView(layer, overlayWrap);

        controls = new LinearLayout(this);
        controls.setOrientation(LinearLayout.VERTICAL);
        controls.setPadding(dp(10), dp(8), dp(10), dp(14));
        controls.setBackgroundColor(0xDD080A10);
        LinearLayout row = new LinearLayout(this);
        row.setOrientation(LinearLayout.HORIZONTAL);
        row.setGravity(Gravity.CENTER);

        camBtn = makeBtn("Camera");
        micBtn = makeBtn("Mic");
        flipBtn = makeBtn("Flip");
        loopBtn = makeBtn("Loop 3s");
        row.addView(camBtn); row.addView(micBtn); row.addView(flipBtn);
        controls.addView(row);
        controls.addView(loopBtn);

        FrameLayout.LayoutParams dockLp = new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.WRAP_CONTENT);
        dockLp.gravity = Gravity.BOTTOM;
        root.addView(controls, dockLp);

        camBtn.setOnClickListener(v -> { camMode = true; switchMode(); });
        micBtn.setOnClickListener(v -> { camMode = false; switchMode(); });
        flipBtn.setOnClickListener(v -> flipCamera());
        loopBtn.setOnClickListener(v -> startLoopback());

        setContentView(root);
        setStatus("Dysco Lens\ncamera: " + camCount + " device(s)\nmode: camera");
        updateButtons();
    }

    private Button makeBtn(String text) {
        Button b = new Button(this);
        b.setText(text);
        b.setTextColor(Color.WHITE);
        b.setTextSize(13);
        b.setAllCaps(false);
        b.setBackgroundColor(0xFF3B2A58);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(0, dp(46), 1f);
        lp.setMargins(dp(3), 0, dp(3), 0);
        b.setLayoutParams(lp);
        return b;
    }

    private void updateButtons() {
        if (micBtn != null) micBtn.setBackgroundColor(camMode ? 0xFF222534 : 0xFF3B2A58);
        if (camBtn != null) camBtn.setBackgroundColor(camMode ? 0xFF3B2A58 : 0xFF222534);
        if (flipBtn != null) flipBtn.setVisibility(camMode ? View.VISIBLE : View.GONE);
        if (loopBtn != null) loopBtn.setVisibility(camMode ? View.GONE : View.VISIBLE);
        if (waveform != null) waveform.setVisibility(camMode ? View.GONE : View.VISIBLE);
        if (textureView != null) textureView.setVisibility(camMode ? View.VISIBLE : View.INVISIBLE);
    }

    private void switchMode() {
        stopLoopback();
        stopCamera();
        stopMic();
        updateButtons();
        if (camMode) {
            setStatus("mode: camera\nstarting preview...");
            if (textureView.isAvailable() && hasPerms()) openCamera();
        } else {
            setStatus("mode: mic\nlistening to Android mic (what apps record)");
            startMicMonitor();
        }
    }

    private void flipCamera() {
        if (camCount < 1) { setStatus("no camera devices"); return; }
        camId = (camId + 1) % camCount;
        if (camMode && hasPerms()) openCamera();
    }

    private void openCamera() {
        stopCamera();
        try {
            camera = Camera.open(camId);
            Camera.CameraInfo info = new Camera.CameraInfo();
            Camera.getCameraInfo(camId, info);
            int result = info.facing == Camera.CameraInfo.CAMERA_FACING_FRONT
                ? (360 - ((info.orientation + 0) % 360)) % 360
                : (info.orientation + 360) % 360;
            camera.setDisplayOrientation(result);
            try {
                Camera.Parameters p = camera.getParameters();
                Camera.Size best = null;
                for (Camera.Size s : p.getSupportedPreviewSizes()) {
                    if (best == null || Math.abs(s.width - 640) + Math.abs(s.height - 480) <
                            Math.abs(best.width - 640) + Math.abs(best.height - 480)) best = s;
                }
                if (best != null) p.setPreviewSize(best.width, best.height);
                camera.setParameters(p);
            } catch (Exception ignored) {}
            SurfaceTexture st = textureView.getSurfaceTexture();
            if (st == null) { setStatus("camera surface unavailable"); return; }
            camera.setPreviewTexture(st);
            camera.startPreview();
            setStatus("mode: camera\n" + CAMERA_LABEL(camId, info.facing) + " LIVE\nwhat target apps get on this lens");
        } catch (Exception e) {
            setStatus("camera " + camId + " failed: " + e.getMessage());
        }
    }

    private String CAMERA_LABEL(int id, int facing) {
        return "CAM " + id + (facing == Camera.CameraInfo.CAMERA_FACING_FRONT ? " (FRONT)" : " (BACK)");
    }

    private void stopCamera() {
        try { if (camera != null) { camera.stopPreview(); camera.release(); } } catch (Exception ignored) {}
        camera = null;
    }

    private void startMicMonitor() {
        if (!hasPerms() || micThread != null || loopThread != null) return;
        micRunning.set(true);
        micThread = new Thread(() -> {
            int min = AudioRecord.getMinBufferSize(SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT);
            int bufSize = Math.max(min * 2, 4096);
            AudioRecord rec = null;
            try {
                rec = new AudioRecord(MediaRecorder.AudioSource.MIC, SAMPLE_RATE,
                        AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, bufSize);
                if (rec.getState() != AudioRecord.STATE_INITIALIZED) { postStatus("mic init failed"); return; }
                activeMicRecord = rec;
                if (!micRunning.get()) return;
                rec.startRecording();
                short[] buf = new short[1024];
                while (micRunning.get()) {
                    int n = rec.read(buf, 0, buf.length);
                    if (n < 0) throw new IllegalStateException("AudioRecord read failed: " + n);
                    if (n == 0) continue;
                    long sum = 0;
                    for (int i = 0; i < n; i++) sum += (long) buf[i] * buf[i];
                    double rms = Math.sqrt(sum / (double) n) / 32768.0;
                    int level = (int) Math.min(100, Math.round(rms * 320));
                    micLevel.set(level);
                    waveform.setLevel(level);
                    final int lvl = level;
                    ui.post(() -> setStatus("mode: mic\nAndroid mic live - level " + lvl + "%\nwhat apps record from this device"));
                }
            } catch (Exception e) {
                postStatus("mic error: " + e.getMessage());
            } finally {
                if (rec != null) { try { rec.stop(); } catch (Exception ignored) {} rec.release(); }
                activeMicRecord = null;
                micRunning.set(false);
                micThread = null;
            }
        }, "lens-mic");
        micThread.start();
    }

    private void stopMic() {
        micRunning.set(false);
        AudioRecord recording = activeMicRecord;
        if (recording != null) try { recording.stop(); } catch (Exception ignored) {}
        Thread thread = micThread;
        if (thread != null) {
            try { thread.join(250); } catch (InterruptedException ignored) { Thread.currentThread().interrupt(); }
        }
        micLevel.set(0);
        if (waveform != null) waveform.setLevel(0);
    }

    private void startLoopback() {
        if (loopThread != null || !hasPerms()) return;
        stopMic();
        if (micThread != null) { setStatus("Microphone is still stopping. Try again."); return; }
        loopRunning = true;
        loopThread = new Thread(() -> {
            ui.post(() -> setStatus("loopback: recording 3s from Android mic..."));
            int min = AudioRecord.getMinBufferSize(SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT);
            AudioRecord rec = null;
            AudioTrack track = null;
            try {
                rec = new AudioRecord(MediaRecorder.AudioSource.MIC, SAMPLE_RATE,
                        AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, Math.max(min * 2, 4096));
                if (rec.getState() != AudioRecord.STATE_INITIALIZED) { ui.post(() -> setStatus("loopback failed: mic not initialized")); return; }
                activeLoopRecord = rec;
                if (!loopRunning) return;
                rec.startRecording();
                ByteArrayOutputStream out = new ByteArrayOutputStream();
                short[] buf = new short[1024];
                long end = System.currentTimeMillis() + 3000;
                while (loopRunning && System.currentTimeMillis() < end) {
                    int n = rec.read(buf, 0, buf.length);
                    if (n < 0) throw new IllegalStateException("Loopback read failed: " + n);
                    if (n == 0) continue;
                    for (int i = 0; i < n; i++) {
                        out.write(buf[i] & 0xFF);
                        out.write((buf[i] >> 8) & 0xFF);
                    }
                    long sum = 0;
                    for (int i = 0; i < n; i++) sum += (long) buf[i] * buf[i];
                    final int lvl = (int) Math.min(100, Math.round(Math.sqrt(sum / (double) n) / 32768.0 * 320));
                    waveform.setLevel(lvl);
                    ui.post(() -> setStatus("loopback: recording 3s - level " + lvl + "%"));
                }
                try { rec.stop(); } catch (Exception ignored) {}
                rec.release(); rec = null; activeLoopRecord = null;
                if (!loopRunning) return;
                byte[] pcm = out.toByteArray();
                ui.post(() -> setStatus("loopback: playing back through Android speaker..."));
                track = new AudioTrack(android.media.AudioManager.STREAM_MUSIC, SAMPLE_RATE,
                        AudioFormat.CHANNEL_OUT_MONO, AudioFormat.ENCODING_PCM_16BIT, Math.max(pcm.length, min), AudioTrack.MODE_STATIC);
                if (track.getState() != AudioTrack.STATE_INITIALIZED || track.write(pcm, 0, pcm.length) != pcm.length) throw new IllegalStateException("Speaker playback initialization failed");
                track.play();
                Thread.sleep(3200);
                if (!loopRunning) return;
                ui.post(() -> setStatus("loopback done - if you heard it in the mini app, audio path is live"));
            } catch (Exception e) {
                ui.post(() -> setStatus("loopback error: " + e.getMessage()));
            } finally {
                if (rec != null) { try { rec.stop(); } catch (Exception ignored) {} rec.release(); }
                if (track != null) { try { track.stop(); } catch (Exception ignored) {} track.release(); }
                activeLoopRecord = null;
                loopRunning = false;
                loopThread = null;
            }
        }, "lens-loop");
        loopThread.start();
    }

    private void stopLoopback() {
        loopRunning = false;
        AudioRecord recording = activeLoopRecord;
        if (recording != null) try { recording.stop(); } catch (Exception ignored) {}
        Thread thread = loopThread;
        if (thread != null) thread.interrupt();
    }

    private void postStatus(String s) { ui.post(() -> setStatus(s)); }
    private void setStatus(String s) { if (status != null) status.setText(s); }

    private int dp(int v) { return Math.round(v * getResources().getDisplayMetrics().density); }

    @Override public void onSurfaceTextureAvailable(SurfaceTexture surface, int width, int height) {
        if (camMode && hasPerms()) openCamera();
    }
    @Override public void onSurfaceTextureSizeChanged(SurfaceTexture surface, int width, int height) {}
    @Override public boolean onSurfaceTextureDestroyed(SurfaceTexture surface) { stopCamera(); return true; }
    @Override public void onSurfaceTextureUpdated(SurfaceTexture surface) {}

    @Override protected void onPause() {
        super.onPause();
        stopLoopback();
        stopCamera();
        stopMic();
    }
    @Override protected void onResume() {
        super.onResume();
        if (camMode && textureView != null && textureView.isAvailable() && hasPerms()) openCamera();
        else if (!camMode && hasPerms() && micThread == null) startMicMonitor();
    }
    @Override protected void onDestroy() {
        stopCamera();
        stopMic();
        stopLoopback();
        super.onDestroy();
    }

    static class WaveformView extends View {
        private final Paint paint = new Paint();
        private final Paint bar = new Paint();
        private volatile int level = 0;
        WaveformView(Context c) {
            super(c);
            paint.setColor(0xFF67DFD9);
            paint.setStrokeWidth(3f);
            paint.setAntiAlias(true);
            bar.setColor(0xFFB98AFF);
            bar.setAntiAlias(true);
            setBackgroundColor(0xFF070910);
        }
        void setLevel(int l) { level = l; postInvalidate(); }
        @Override protected void onDraw(Canvas canvas) {
            super.onDraw(canvas);
            int w = getWidth(), h = getHeight();
            if (w == 0 || h == 0) return;
            paint.setAlpha(40);
            for (int i = 1; i < 6; i++) canvas.drawLine(0, h * i / 6f, w, h * i / 6f, paint);
            paint.setAlpha(220);
            int cy = h / 2;
            int bars = 36;
            int gap = w / bars;
            for (int i = 0; i < bars; i++) {
                double phase = (System.currentTimeMillis() / 160.0) + i * 0.7;
                double wave = Math.abs(Math.sin(phase));
                int bh = (int) ((h * 0.08) + (h * 0.34) * (level / 100.0) * (0.35 + wave));
                bar.setAlpha((int) (100 + 155 * (level / 100.0)));
                float x = i * gap + gap * 0.25f;
                canvas.drawRoundRect(x, cy - bh, x + gap * 0.5f, cy + bh, 4f, 4f, bar);
            }
            paint.setAlpha(255);
            paint.setTextSize(58f);
            paint.setFakeBoldText(true);
            canvas.drawText("ANDROID MIC", 36f, 90f, paint);
            paint.setTextSize(38f);
            paint.setAlpha(170);
            canvas.drawText("what target apps record", 36f, 145f, paint);
        }
    }
}
