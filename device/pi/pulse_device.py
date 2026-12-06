#!/usr/bin/env python3
"""The Pulse device, on a Raspberry Pi with a USB camera.

It watches the face itself, picks the face tasks and the stimulus moments itself, decides and signs. The browser
only shows what the device tells it. Protocol: device/PROTOCOL.md.

    python pulse_device.py                 # camera 0, port 8765
    python pulse_device.py --camera 1 --no-preview
    python pulse_device.py --sensor /dev/ttyUSB0   # also read a contact pulse sensor from the ESP32

The key is this device's own (device/README.md): the DEVICE_KEY environment variable, or DEVICE_KEY= in device/secrets.env.
"""

from __future__ import annotations

import argparse
import asyncio
import base64
import json
import os
import threading
import time
from collections import deque
from pathlib import Path

import cv2
import mediapipe as mp
from websockets.asyncio.server import serve

import signal_math as sm
from check import Check, Frame, parse_start

HERE = Path(__file__).resolve().parent
MODEL = HERE.parent.parent / "web" / "public" / "models" / "face_landmarker.task"

# Landmark numbers in the 478-point face mesh (the same as web/src/sensors/face.ts).
FOREHEAD, CHEEK_A, CHEEK_B, FACE_EDGE_A, FACE_EDGE_B = 151, 50, 280, 234, 454


def now_ms() -> float:
    return time.monotonic() * 1000


def load_key() -> str:
    key = os.environ.get("DEVICE_KEY", "")
    env_file = HERE.parent / "secrets.env"
    if not key and env_file.exists():
        for line in env_file.read_text().splitlines():
            if line.startswith("DEVICE_KEY="):
                key = line.split("=", 1)[1].strip()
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
            with self.lock:
                self.pending.append(frame)
                self.frames_seen += 1
                if self.preview and self.frames_seen % 3 == 0:
                    small = cv2.resize(bgr, (320, 240))
                    ok, jpg = cv2.imencode(".jpg", small, [cv2.IMWRITE_JPEG_QUALITY, 60])
                    if ok:
                        self.jpeg = jpg.tobytes()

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
        # Head pose for the face tasks, in the picture's own (unmirrored) coordinates.
        yaw, pitch, roll = sm.head_pose(points, w, h)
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
            return Frame(t=t, found=False, blink=blink, gaze_x=gaze, yaw=yaw, pitch=pitch, roll=roll)
        r, g, b = (sum(p[k] for p in patches) / len(patches) for k in range(3))
        return Frame(
            t=t, found=True, blink=blink, gaze_x=gaze, yaw=yaw, pitch=pitch, roll=roll,
            red=float(r), green=float(g), blue=float(b),
        )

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
    """Optional: the hand unit, an ESP32 that streams {"type":"s","t":..,"p":..,"m":..} lines over USB.

    p is the contact pulse sensor, m the gyroscope under the hand (0 when it has none).
    """

    def __init__(self, port: str):
        super().__init__(daemon=True)
        import serial  # pyserial; only needed with --sensor

        self.serial = serial.Serial(port, 115200, timeout=1)
        self.samples: deque[tuple[float, float]] = deque(maxlen=3000)
        self.motion: deque[tuple[float, float]] = deque(maxlen=3000)
        self.has_motion = False
        self.lock = threading.Lock()
        self.buzz_done = threading.Event()
        self.despike = sm.Despiker()  # this Pi's power puts dips into the sensor's value
        self.buzz_rms: float | None = None

    def run(self) -> None:
        while True:
            line = self.serial.readline().decode(errors="ignore").strip()
            if not line.startswith("{"):
                continue
            try:
                m = json.loads(line)
            except ValueError:
                continue
            if m.get("type") == "s":
                with self.lock:
                    # Stamped on arrival with this device's clock; USB adds a few ms at most.
                    t = now_ms()
                    self.samples.append((t, self.despike.add(float(m["p"]))))
                    turning = float(m.get("m", 0))
                    self.has_motion = self.has_motion or turning != 0
                    if self.has_motion:
                        self.motion.append((t, turning))
            elif m.get("type") == "buzz":
                self.buzz_rms = float(m.get("rms", 0))
                self.buzz_done.set()

    def buzz(self, hz: int = 60, ms: int = 500) -> float | None:
        """Buzz the hand unit's relay; the unit's average shake in thousandths of g, or None with no answer.

        Blocks for the length of the buzz: call it from a thread, not from the event loop."""
        self.buzz_done.clear()
        self.buzz_rms = None
        self.serial.write(('{"cmd":"buzz","hz":%d,"ms":%d}\n' % (hz, ms)).encode())  # the firmware takes no spaces
        return self.buzz_rms if self.buzz_done.wait(ms / 1000 + 2.5) else None

    def take(self) -> list[tuple[float, float]]:
        with self.lock:
            out = list(self.samples)
            self.samples.clear()
        return out

    def take_motion(self) -> list[tuple[float, float]]:
        with self.lock:
            out = list(self.motion)
            self.motion.clear()
        return out


class Lights:
    """Optional: the device's own left and right lamps and a buzzer on GPIO pins (--gpio)."""

    def __init__(self, left: int, right: int, buzzer: int, both: bool = True):
        from gpiozero import LED, Buzzer  # only on the Pi

        # both: every flash lights the two lamps together (the team's choice on 2026-12-06: one
        # small lamp was easy to miss). Otherwise only the lamp on the side the check picked.
        self.both = both

        # One pin for both sides (--gpio 17,17,22) is the build with a single transistor: both
        # lamps hang on it and flash together. A pin can only be claimed once, so it is shared.
        self.left = LED(left)
        self.right = self.left if right == left else LED(right)
        self.buzzer = Buzzer(buzzer)

    def fire(self, side: str) -> None:
        lamps = [self.left, self.right] if self.both else [self.left if side == "L" else self.right]
        if lamps[0] is lamps[-1]:
            lamps = lamps[:1]  # one pin drives both lamps
        for lamp in lamps:
            lamp.blink(on_time=0.18, off_time=0, n=1)  # one flash; never a strobe
        self.buzzer.blink(on_time=0.15, off_time=0, n=1)


class DeviceBody:
    """Everything the check can sense and do, gathered behind the interface in check.py."""

    def __init__(self, eyes: Eyes, hub: SensorHub | None, lights: Lights | None):
        self.eyes, self.hub, self.lights = eyes, hub, lights

    def frames(self) -> list[Frame]:
        return self.eyes.frames()

    def pulse_samples(self) -> list[tuple[float, float]]:
        return self.hub.take() if self.hub else []

    def motion_samples(self) -> list[tuple[float, float]]:
        return self.hub.take_motion() if self.hub else []

    def stimulus(self, index: int, side: str) -> None:
        if self.lights:
            self.lights.fire(side)

    def instruction(self, index: int, kind: str) -> None:
        pass  # the screen shows the instruction; this device has no display of its own


async def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--camera", type=int, default=0)
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--id", default="pulse-pi-01")
    parser.add_argument("--no-preview", action="store_true", help="do not send the picture to the screen")
    parser.add_argument("--sensor", help="serial port of an ESP32 with a contact pulse sensor")
    parser.add_argument("--gpio", help="pins of the left lamp, right lamp and buzzer, e.g. 17,27,22; give the same pin twice when one transistor drives both lamps (17,17,22)")
    parser.add_argument(
        "--one-side",
        action="store_true",
        help="with --gpio: flash only the lamp on the side the check picked, and count the eyes turning "
        "toward it as a reaction. Without this, every flash lights both lamps and the side means nothing.",
    )
    parser.add_argument(
        "--require-gaze",
        action="store_true",
        help="with --gpio: no pass unless the eyes turned toward the lit lamp more often than away. "
        "Only once the eye direction is confirmed on real faces (GAZE_SIGN in signal_math.py).",
    )
    parser.add_argument(
        "--pulse-optional",
        action="store_true",
        help="pass on reactions alone. Then do not claim on stage that this device reads a pulse.",
    )
    args = parser.parse_args()

    key = load_key()
    eyes = Eyes(args.camera, preview=not args.no_preview)
    eyes.start()
    hub = SensorHub(args.sensor) if args.sensor else None
    if hub:
        hub.start()
    lights = Lights(*(int(p) for p in args.gpio.split(",")), both=not args.one_side) if args.gpio else None
    body = DeviceBody(eyes, hub, lights)
    busy = asyncio.Lock()

    async def handler(ws) -> None:
        async def send(message: dict) -> None:
            await ws.send(json.dumps(message))

        async def previews() -> None:
            while True:
                jpg = eyes.take_jpeg()
                if jpg:
                    await send({"type": "frame", "jpg": base64.b64encode(jpg).decode()})
                await asyncio.sleep(0.1)

        async def idle_stream() -> None:
            # Between checks the hand unit's wave still goes to the screen, as the hand unit does
            # when it is used alone: the screen can then show that a pulse is there before a check
            # is started. During a check the check itself sends the samples.
            while True:
                if hub and not busy.locked():
                    turning = hub.take_motion()
                    m_now = round(turning[-1][1], 2) if turning else 0
                    for t, v in hub.take():
                        if busy.locked():
                            break
                        await send({"type": "s", "t": round(t), "p": round(v, 1), "m": m_now})
                await asyncio.sleep(0.1)

        preview_task = asyncio.create_task(previews()) if eyes.preview else None
        idle_task = asyncio.create_task(idle_stream()) if hub else None
        try:
            async for raw in ws:
                try:
                    m = json.loads(raw)
                except ValueError:
                    continue
                if m.get("cmd") == "hello":
                    await send(
                        {
                            "type": "hello",
                            "id": args.id,
                            "fw": "pi-0.2",
                            "pulse": True,
                            "gyro": bool(hub and hub.has_motion),
                            "touch": False,
                            "camera": True,
                            "tasks": True,
                            # Its own lamp on one side is the flash, so the screen must not flash too.
                            "lamps": bool(lights),
                        }
                    )
                elif m.get("cmd") == "start":
                    started = parse_start(m)
                    if started is None or busy.locked():
                        continue  # a nonce or ctx in the wrong shape is never signed; one check at a time
                    async with busy:
                        eyes.frames()  # drop what was seen before this check
                        if hub:
                            hub.take()
                            hub.take_motion()
                        check = Check(
                            key=key,
                            device_id=args.id,
                            body=body,
                            send=send,
                            now_ms=now_ms,
                            sleep=asyncio.sleep,
                            require_pulse=not args.pulse_optional,
                            face_tasks=True,
                            side_lamps=bool(lights) and args.one_side,  # both lamps together: no side to look toward
                            require_gaze=args.require_gaze and args.one_side,
                            buzz=(lambda: asyncio.to_thread(hub.buzz)) if hub else None,
                        )
                        await send(await check.run(*started))
        finally:
            if preview_task:
                preview_task.cancel()
            if idle_task:
                idle_task.cancel()

    print(f"Pulse device {args.id} listening on ws://0.0.0.0:{args.port}")
    async with serve(handler, "0.0.0.0", args.port):
        await asyncio.Future()


if __name__ == "__main__":
    asyncio.run(main())
