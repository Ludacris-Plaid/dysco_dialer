#!/usr/bin/env python3
"""Dysco face relay: image -> DeepFaceLive-style live frames to the cloud Android camera.

POST /start {sessionId, imageBase64, cameraUrl} -> runs an inswapper loop posting JPEG frames.
POST /stop {sessionId}
GET /health
"""
import base64
import io
import json
import math
import os
import threading
import time
import traceback
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import cv2
import numpy as np
import requests
from insightface.app import FaceAnalysis
import insightface.model_zoo

ROOT = os.path.dirname(os.path.abspath(__file__))
MODELS = os.path.join(ROOT, "models")
SWAPPER_PATH = os.path.join(MODELS, "inswapper_128.onnx")
DRIVER_PATH = os.path.join(MODELS, "driver.jpg")
OUT_W, OUT_H = 640, 480
FPS = 12

app = FaceAnalysis(name="buffalo_l", root=MODELS, providers=["CPUExecutionProvider"])
app.prepare(ctx_id=-1, det_size=(640, 640))
swapper = insightface.model_zoo.get_model(SWAPPER_PATH, providers=["CPUExecutionProvider"])

workers = {}
previews = {}
lock = threading.Lock()


def load_driver():
    img = cv2.imread(DRIVER_PATH)
    if img is None:
        raise RuntimeError("driver image missing")
    faces = app.get(img)
    if not faces:
        raise RuntimeError("no face in driver image")
    # use the largest face as target, crop a portrait-ish 4:3 frame around it
    f = max(faces, key=lambda x: (x.bbox[2] - x.bbox[0]) * (x.bbox[3] - x.bbox[1]))
    x1, y1, x2, y2 = [float(v) for v in f.bbox]
    bw, bh = x2 - x1, y2 - y1
    cx, cy = (x1 + x2) / 2.0, (y1 + y2) / 2.0 + bh * 0.25
    cw = max(bw * 4.2, 360.0)
    ch = cw * 3.0 / 4.0
    ox, oy = int(cx - cw / 2), int(cy - ch / 2)
    canvas = np.zeros((int(ch), int(cw), 3), dtype=np.uint8)
    sx1, sy1 = max(0, ox), max(0, oy)
    sx2, sy2 = min(img.shape[1], int(ox + cw)), min(img.shape[0], int(oy + ch))
    if sx2 > sx1 and sy2 > sy1:
        canvas[sy1 - oy:sy2 - oy, sx1 - ox:sx2 - ox] = img[sy1:sy2, sx1:sx2]
    crop = cv2.resize(canvas, (640, 480), interpolation=cv2.INTER_LINEAR)
    cfaces = app.get(crop)
    if not cfaces:
        raise RuntimeError("no face in cropped driver")
    cf = max(cfaces, key=lambda x: (x.bbox[2] - x.bbox[0]) * (x.bbox[3] - x.bbox[1]))
    return crop, cf


driver_frame, driver_face = load_driver()


def detect_face(bgr):
    faces = app.get(bgr)
    if not faces:
        return None
    return max(faces, key=lambda x: (x.bbox[2] - x.bbox[0]) * (x.bbox[3] - x.bbox[1]))


def make_swapped(image_b64):
    raw = base64.b64decode(image_b64.split(",")[-1])
    arr = np.frombuffer(raw, np.uint8)
    src = cv2.imdecode(arr, cv2.IMREAD_COLOR)
    if src is None:
        raise ValueError("bad image")
    src_face = detect_face(src)
    if src_face is None:
        raise ValueError("no face detected in uploaded image")
    out = swapper.get(driver_frame.copy(), driver_face, src_face, paste_back=True)
    return out


def worker_loop(session_id, stop_event, base_frame, camera_url):
    t0 = time.time()
    frames = 0
    h, w = base_frame.shape[:2]
    while not stop_event.is_set():
        t = time.time() - t0
        scale = 1.0 + 0.018 * math.sin(t * 1.1)
        angle = 1.6 * math.sin(t * 0.8)
        dx = 7.0 * math.sin(t * 0.6)
        dy = 4.0 * math.sin(t * 0.9)
        m = cv2.getRotationMatrix2D((w / 2, h / 2), angle, scale)
        m[0, 2] += dx
        m[1, 2] += dy
        frame = cv2.warpAffine(base_frame, m, (w, h), borderMode=cv2.BORDER_REPLICATE)
        ok, jpg = cv2.imencode(".jpg", frame, [int(cv2.IMWRITE_JPEG_QUALITY), 86])
        if ok:
            try:
                requests.post(camera_url, data=jpg.tobytes(), headers={"Content-Type": "image/jpeg"}, timeout=3)
                frames += 1
            except Exception:
                pass
        time.sleep(1.0 / FPS)


class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        print(time.strftime("%H:%M:%S"), fmt % args, flush=True)

    def _send(self, code, payload):
        body = json.dumps(payload).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/health":
            with lock:
                sessions = [{"sessionId": sid, "frames": w["frames"], "startedAt": w["startedAt"]} for sid, w in workers.items()]
                prev = [{"previewId": pid, "frames": p["frames"], "clients": p.get("clients", 0)} for pid, p in previews.items()]
            return self._send(200, {"ok": True, "driver": [OUT_W, OUT_H], "fps": FPS, "active": sessions, "previews": prev})
        if self.path.startswith("/preview/") and self.path.endswith("/stream"):
            pid = self.path.split("/")[2]
            with lock:
                info = previews.get(pid)
            if not info:
                return self._send(404, {"error": "preview not found"})
            info["clients"] = info.get("clients", 0) + 1
            info["lastClientAt"] = time.time()
            self.send_response(200)
            self.send_header("Content-Type", "multipart/x-mixed-replace; boundary=frame")
            self.send_header("Cache-Control", "no-store, no-cache")
            self.end_headers()
            last_seq = -1
            try:
                while True:
                    with lock:
                        p = previews.get(pid)
                        jpg = p.get("latest") if p else None
                        seq = p.get("seq") if p else None
                    if not p or p["stop"].is_set():
                        break
                    if jpg and seq != last_seq:
                        last_seq = seq
                        self.wfile.write(b"--frame\r\nContent-Type: image/jpeg\r\nContent-Length: " + str(len(jpg)).encode() + b"\r\n\r\n" + jpg + b"\r\n")
                        self.wfile.flush()
                    time.sleep(1.0 / FPS)
            except Exception:
                pass
            info["clients"] = max(0, info.get("clients", 0) - 1)
            info["lastClientAt"] = time.time()
            return None
        self._send(404, {"error": "not found"})

    def do_POST(self):
        n = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(n) if n else b"{}"
        try:
            body = json.loads(raw.decode())
        except Exception:
            return self._send(400, {"error": "bad json"})
        if self.path == "/stop":
            sid = str(body.get("sessionId") or "")
            with lock:
                w = workers.pop(sid, None)
            if w:
                w["stop"].set()
            return self._send(200, {"ok": True, "stopped": bool(w)})
        if self.path == "/preview/stop":
            pid = str(body.get("previewId") or "")
            with lock:
                p = previews.pop(pid, None)
            if p:
                p["stop"].set()
            return self._send(200, {"ok": True, "stopped": bool(p)})
        if self.path == "/preview":
            image = str(body.get("imageBase64") or "")
            if not image:
                return self._send(400, {"error": "imageBase64 required"})
            try:
                base = make_swapped(image)
            except Exception as e:
                return self._send(400, {"error": str(e)})
            pid = uuid.uuid4().hex
            stop = threading.Event()
            info = {"stop": stop, "frames": 0, "seq": 0, "latest": None, "clients": 0, "startedAt": time.time()}
            with lock:
                previews[pid] = info
            th = threading.Thread(target=self._run_preview, args=(pid, stop, base, info), daemon=True)
            th.start()
            return self._send(200, {"ok": True, "previewId": pid, "size": [480, 640]})
        if self.path == "/start":
            sid = str(body.get("sessionId") or "")
            camera = str(body.get("cameraUrl") or "")
            image = str(body.get("imageBase64") or "")
            if not sid or not camera or not image:
                return self._send(400, {"error": "sessionId, imageBase64 and cameraUrl required"})
            try:
                base = make_swapped(image)
            except Exception as e:
                return self._send(400, {"error": str(e)})
            with lock:
                old = workers.pop(sid, None)
                if old:
                    old["stop"].set()
                stop = threading.Event()
                info = {"stop": stop, "frames": 0, "startedAt": time.time()}
                th = threading.Thread(target=self._run_worker, args=(sid, stop, base, camera, info), daemon=True)
                th.start()
                workers[sid] = info
            return self._send(200, {"ok": True, "sessionId": sid, "size": [OUT_W, OUT_H]})
        self._send(404, {"error": "not found"})

    def _run_preview(self, pid, stop, base, info):
        h, w = base.shape[:2]
        cx = int((driver_face.bbox[0] + driver_face.bbox[2]) / 2)
        cw = 360
        x0 = max(0, min(w - cw, cx - cw // 2))
        portrait = cv2.resize(base[0:h, x0:x0 + cw], (480, 640), interpolation=cv2.INTER_LINEAR)
        ph, pw = portrait.shape[:2]
        t0 = time.time()
        count = 0
        while not stop.is_set() and time.time() - t0 < 600:
            if time.time() - info.get("lastClientAt", info["startedAt"]) > 20:
                break
            t = time.time() - t0
            scale = 1.0 + 0.012 * math.sin(t * 1.1)
            angle = 1.2 * math.sin(t * 0.8)
            dx = 4.0 * math.sin(t * 0.6)
            dy = 3.0 * math.sin(t * 0.9)
            m = cv2.getRotationMatrix2D((pw / 2, ph / 2), angle, scale)
            m[0, 2] += dx
            m[1, 2] += dy
            frame = cv2.warpAffine(portrait, m, (pw, ph), borderMode=cv2.BORDER_REPLICATE)
            ok, jpg = cv2.imencode(".jpg", frame, [int(cv2.IMWRITE_JPEG_QUALITY), 82])
            if ok:
                with lock:
                    p = previews.get(pid)
                    if not p:
                        break
                    p["latest"] = jpg.tobytes()
                    p["seq"] = p.get("seq", 0) + 1
                    p["frames"] = count = count + 1
            time.sleep(1.0 / FPS)
        with lock:
            previews.pop(pid, None)


    def _run_worker(self, sid, stop, base, camera, info):
        # wrapper to keep frame counter visible on the worker dict
        t0 = time.time()
        h, w = base.shape[:2]
        count = 0
        while not stop.is_set():
            t = time.time() - t0
            scale = 1.0 + 0.018 * math.sin(t * 1.1)
            angle = 1.6 * math.sin(t * 0.8)
            dx = 7.0 * math.sin(t * 0.6)
            dy = 4.0 * math.sin(t * 0.9)
            m = cv2.getRotationMatrix2D((w / 2, h / 2), angle, scale)
            m[0, 2] += dx
            m[1, 2] += dy
            frame = cv2.warpAffine(base, m, (w, h), borderMode=cv2.BORDER_REPLICATE)
            ok, jpg = cv2.imencode(".jpg", frame, [int(cv2.IMWRITE_JPEG_QUALITY), 86])
            if ok:
                try:
                    requests.post(camera, data=jpg.tobytes(), headers={"Content-Type": "image/jpeg"}, timeout=3)
                    count += 1
                    with lock:
                        if sid in workers:
                            workers[sid]["frames"] = count
                except Exception:
                    pass
            time.sleep(1.0 / FPS)


if __name__ == "__main__":
    port = int(os.environ.get("FACE_ENGINE_PORT", "8900"))
    print(f"face engine on 127.0.0.1:{port} driver={OUT_W}x{OUT_H} fps={FPS}", flush=True)
    ThreadingHTTPServer(("127.0.0.1", port), Handler).serve_forever()
