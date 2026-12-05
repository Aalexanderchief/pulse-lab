#!/usr/bin/env python3
"""The Pulse device, on a Raspberry Pi with a USB camera.

It watches the face itself, picks the stimulus moments itself, decides and signs. The browser
only shows what the device tells it. Protocol: device/PROTOCOL.md.

    python pulse_device.py                 # camera 0, port 8765
    python pulse_device.py --camera 1 --no-preview
    python pulse_device.py --sensor /dev/ttyUSB0   # also read a contact pulse sensor from the ESP32

DEVICE_KEY is this device's own key, HMAC-SHA256(DEVICE_MASTER_KEY, id) in hex, never the master key.
It comes from the environment, or from device/secrets.env. The screen must connect from an allowed
Origin and send the pairing token (--pairing-token or PAIRING_TOKEN; a random one is printed otherwise).
"""

from __future__ import annotations

import argparse
import asyncio
import base64
import hmac
import json
import math
import os
import secrets
import threading
import time
from collections import deque
from pathlib import Path

import cv2
import mediapipe as mp
from websockets.asyncio.server import serve
from websockets.exceptions import ConnectionClosed

from check import DEVICE_ID_RE, Check, Frame, parse_start

HERE = Path(__file__).resolve().parent
MODEL = HERE.parent.parent / "web" / "public" / "models" / "face_landmarker.task"

# Landmark numbers in the 478-point face mesh (the same as web/src/sensors/face.ts).
FOREHEAD, CHEEK_A, CHEEK_B, FACE_EDGE_A, FACE_EDGE_B = 151, 50, 280, 234, 454

DEFAULT_ORIGINS = "http://localhost:5173,http://127.0.0.1:5173,http://localhost:4173"


def now_ms() -> float:
    return time.monotonic() * 1000


def load_setting(name: str) -> str:
    """From the environment, else from device/secrets.env (quotes around the value are removed)."""
    value = os.environ.get(name, "")
    env_file = HERE.parent / "secrets.env"
    if not value and env_file.exists():
        for line in env_file.read_text().splitlines():
            key, sep, rest = line.partition("=")
            if sep and key.strip() == name:
                value = rest.strip().strip("\"'")
    return value


def load_key() -> str:
    key = load_setting("DEVICE_KEY")
    if not key:
        raise SystemExit("No device key. Set DEVICE_KEY or write DEVICE_KEY=... into device/secrets.env")
    return key


class Eyes(threading.Thread):
    """Reads the camera and the face tracker on its own thread, so the check never waits for a frame."""

    def __init__(self, camera_index: int, preview: bool):
        super().__init__(daemon=True)
        self.capture = cv2.VideoCapture(camera_index)
        self.capture.set(cv2.CAP_PROP_FRAME_WIDTH, 640)
        self.capture.set(cv2.CAP_PROP_FRAME_HEIGHT, 480)
        self.capture.set(cv2.CAP_PROP_FPS, 30)
        if not self.capture.isOpened():
            raise SystemExit(f"Camera {camera_index} did not open")
        options = mp.tasks.vision.FaceLandmarkerOptions(
            base_options=mp.tasks.BaseOptions(model_asset_path=str(MODEL)),
            running_mode=mp.tasks.vision.RunningMode.VIDEO,
            num_faces=1,
            output_face_blendshapes=True,
        )
        self.landmarker = mp.tasks.vision.FaceLandmarker.create_from_options(options)
        self.preview = preview
        self.pending: deque[Frame] = deque(maxlen=600)
        self.jpeg: bytes | None = None
        self.lock = threading.Lock()
        self.frames_seen = 0
        self.running = True

    def run(self) -> None:
        last_stamp = 0
        while self.running:
            ok, bgr = self.capture.read()
            if not ok:
                time.sleep(0.01)
                continue
            t = now_ms()
            stamp = max(int(t), last_stamp + 1)  # the tracker needs strictly increasing timestamps
            last_stamp = stamp
            rgb = cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB)
            result = self.landmarker.detect_for_video(mp.Image(image_format=mp.ImageFormat.SRGB, data=rgb), stamp)
            frame = self.read_face(t, rgb, result)
            self.frames_seen += 1
            encoded = None
            if self.preview and self.frames_seen % 3 == 0:
                # Encoded before taking the lock, so the check never waits for it.
                ok, jpg = cv2.imencode(".jpg", cv2.resize(bgr, (320, 240)), [cv2.IMWRITE_JPEG_QUALITY, 60])
                if ok:
                    encoded = jpg.tobytes()
            with self.lock:
                self.pending.append(frame)
                if encoded:
                    self.jpeg = encoded

    @staticmethod
    def read_face(t: float, rgb, result) -> Frame:
        if not result.face_landmarks or not result.face_blendshapes:
            return Frame(t=t, found=False)
        points = result.face_landmarks[0]
        score = {c.category_name: c.score for c in result.face_blendshapes[0]}
        blink = max(score.get("eyeBlinkLeft", 0.0), score.get("eyeBlinkRight", 0.0))
        # "Left" and "Right" are the subject's own; positive means a look toward the screen's right side.
        gaze = (
            score.get("eyeLookInLeft", 0.0)
            + score.get("eyeLookOutRight", 0.0)
            - score.get("eyeLookOutLeft", 0.0)
            - score.get("eyeLookInRight", 0.0)
        ) / 2
        h, w, _ = rgb.shape
        face_width = abs(points[FACE_EDGE_B].x - points[FACE_EDGE_A].x) * w
        patches = []
        for index, pw, ph in ((FOREHEAD, 0.3, 0.12), (CHEEK_A, 0.15, 0.15), (CHEEK_B, 0.15, 0.15)):
            cx, cy = points[index].x * w, points[index].y * h
            x0, y0 = int(cx - face_width * pw / 2), int(cy - face_width * ph / 2)
            x1, y1 = int(x0 + max(2, face_width * pw)), int(y0 + max(2, face_width * ph))
            if x0 < 0 or y0 < 0 or x1 > w or y1 > h:
                continue
            patches.append(rgb[y0:y1, x0:x1].reshape(-1, 3).mean(axis=0))
        if not patches:
            return Frame(t=t, found=False, blink=blink, gaze_x=gaze)
        r, g, b = (sum(p[k] for p in patches) / len(patches) for k in range(3))
        return Frame(t=t, found=True, blink=blink, gaze_x=gaze, red=float(r), green=float(g), blue=float(b))

    # The Body interface that check.py asks for.

    def frames(self) -> list[Frame]:
        with self.lock:
            out = list(self.pending)
            self.pending.clear()
        return out

    def take_jpeg(self) -> bytes | None:
        with self.lock:
            jpg, self.jpeg = self.jpeg, None
        return jpg


class SensorHub(threading.Thread):
    """Optional: a contact pulse sensor on an ESP32 that streams {"type":"s","t":..,"p":..,"m":..} lines over USB."""

    def __init__(self, port: str):
        super().__init__(daemon=True)
        import serial  # pyserial; only needed with --sensor

        self.serial = serial.Serial(port, 115200, timeout=1)
        self.samples: deque[tuple[float, float, float]] = deque(maxlen=3000)
        self.lock = threading.Lock()
        self.has_gyro = False

    def run(self) -> None:
        while True:
            try:
                self.read_line()
            except (ValueError, KeyError, TypeError):
                continue  # a garbled line
            except Exception as error:  # the cable is out: keep the thread alive and try again
                print(f"Pulse sensor: {error}; retrying")
                time.sleep(1)
                try:
                    self.serial.close()
                    self.serial.open()
                except Exception:
                    pass

    def read_line(self) -> None:
        line = self.serial.readline().decode(errors="ignore").strip()
        if not line.startswith("{"):
            return
        m = json.loads(line)
        if m.get("type") != "s":
            return
        p, motion = float(m["p"]), float(m.get("m", 0))
        if not (math.isfinite(p) and math.isfinite(motion)):
            return
        if motion:
            self.has_gyro = True
        with self.lock:
            # Stamped on arrival with this device's clock; USB adds a few ms at most.
            self.samples.append((now_ms(), p, motion))

    def take(self) -> list[tuple[float, float, float]]:
        with self.lock:
            out = list(self.samples)
            self.samples.clear()
        return out


class Lights:
    """Optional: the device's own left and right lamps and a buzzer on GPIO pins (--gpio)."""

    def __init__(self, left: int, right: int, buzzer: int):
        from gpiozero import LED, Buzzer  # only on the Pi

        self.left, self.right, self.buzzer = LED(left), LED(right), Buzzer(buzzer)

    def fire(self, side: str) -> None:
        lamp = self.left if side == "L" else self.right
        lamp.blink(on_time=0.18, off_time=0, n=1)
        self.buzzer.blink(on_time=0.15, off_time=0, n=1)


class DeviceBody:
    """Everything the check can sense and do, gathered behind the interface in check.py."""

    def __init__(self, eyes: Eyes, hub: SensorHub | None, lights: Lights | None):
        self.eyes, self.hub, self.lights = eyes, hub, lights

    def frames(self) -> list[Frame]:
        return self.eyes.frames()

    def pulse_samples(self) -> list[tuple[float, float, float]]:
        return self.hub.take() if self.hub else []

    def stimulus(self, index: int, side: str) -> None:
        if self.lights:
            self.lights.fire(side)


def make_handler(*, device_id: str, key: str, token: str, eyes, hub, lights, require_pulse: bool):
    """The WebSocket side. Nothing is sent and no check starts until "hello" carries the pairing token."""
    body = DeviceBody(eyes, hub, lights)
    owner = None  # the one authenticated screen

    async def handler(ws) -> None:
        nonlocal owner
        preview_task = None

        async def send(message: dict) -> None:
            await ws.send(json.dumps(message))

        async def previews() -> None:
            while True:
                jpg = eyes.take_jpeg()
                if jpg:
                    await send({"type": "frame", "jpg": base64.b64encode(jpg).decode()})
                await asyncio.sleep(0.1)

        try:
            async for raw in ws:
                try:
                    m = json.loads(raw)
                except ValueError:
                    continue
                if not isinstance(m, dict):
                    continue
                if m.get("cmd") == "hello":
                    if owner is not ws:
                        given = m.get("token")
                        if not isinstance(given, str) or not hmac.compare_digest(
                            given.encode(errors="replace"), token.encode()
                        ):
                            await ws.close(1008, "bad pairing token")
                            return
                        if owner is not None:
                            await ws.close(1013, "another screen is connected")
                            return
                        owner = ws
                        if eyes.preview:
                            preview_task = asyncio.create_task(previews())
                    await send(
                        {
                            "type": "hello",
                            "id": device_id,
                            "fw": "0.2",
                            "pulse": require_pulse,
                            "gyro": bool(hub and hub.has_gyro),
                            "touch": False,
                            "camera": True,
                            "ir": False,
                            "leds": lights is not None,
                        }
                    )
                elif m.get("cmd") == "start" and owner is ws:
                    start = parse_start(m)
                    if start is None:
                        continue  # a malformed nonce or ctx is never signed
                    # This loop reads nothing more until the verdict is out: one check at a time.
                    check = Check(
                        key=key,
                        device_id=device_id,
                        body=body,
                        send=send,
                        now_ms=now_ms,
                        sleep=asyncio.sleep,
                        require_pulse=require_pulse,
                    )
                    await send(await check.run(*start))
        except ConnectionClosed:
            pass
        finally:
            if preview_task:
                preview_task.cancel()
            if owner is ws:
                owner = None

    return handler


async def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--camera", type=int, default=0)
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--id", default="pulse-pi-01")
    parser.add_argument("--no-preview", action="store_true", help="do not send the picture to the screen")
    parser.add_argument("--sensor", help="serial port of an ESP32 with a contact pulse sensor")
    parser.add_argument("--gpio", help="pins of the left lamp, right lamp and buzzer, e.g. 17,27,22")
    parser.add_argument(
        "--pulse-optional",
        action="store_true",
        help="pass on reactions alone. Then do not claim on stage that this device reads a pulse.",
    )
    parser.add_argument(
        "--allowed-origins",
        default=DEFAULT_ORIGINS,
        help="comma-separated web page origins that may connect (default: %(default)s)",
    )
    parser.add_argument("--pairing-token", help="what the screen must send in hello (or PAIRING_TOKEN)")
    args = parser.parse_args()

    if not DEVICE_ID_RE.fullmatch(args.id):
        raise SystemExit("--id may hold only letters, digits, dot, dash and underscore (at most 64)")
    origins = [o.strip().rstrip("/") for o in args.allowed_origins.split(",") if o.strip()]
    if not origins:
        raise SystemExit("--allowed-origins is empty")
    key = load_key()
    token = args.pairing_token or load_setting("PAIRING_TOKEN")
    if not token:
        token = secrets.token_hex(4)
        print(f"Pairing token for this run: {token}")
    eyes = Eyes(args.camera, preview=not args.no_preview)
    eyes.start()
    hub = SensorHub(args.sensor) if args.sensor else None
    if hub:
        hub.start()
    lights = Lights(*(int(p) for p in args.gpio.split(","))) if args.gpio else None
    handler = make_handler(
        device_id=args.id,
        key=key,
        token=token,
        eyes=eyes,
        hub=hub,
        lights=lights,
        require_pulse=not args.pulse_optional,
    )

    print(f"Pulse device {args.id} listening on ws://0.0.0.0:{args.port} for {', '.join(origins)}")
    async with serve(handler, "0.0.0.0", args.port, origins=origins):
        await asyncio.Future()


if __name__ == "__main__":
    asyncio.run(main())
