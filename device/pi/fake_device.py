#!/usr/bin/env python3
"""A device with no camera: the real check and the real signing, in front of a scripted body.

For working on the screen and the network link without the Pi. It announces itself as
simulated, and the screen labels it so.

    DEVICE_KEY=dev-device-key-change-me python fake_device.py            # a living person
    DEVICE_KEY=dev-device-key-change-me python fake_device.py --dead     # nothing reacts, no pulse
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import time

from check import PREWARM_MS, Check, parse_start
from test_check import ScriptedBody

DEVICE_ID = "pulse-fake"


class RealClock:
    """Starts at PREWARM_MS, as if the sensors had been watching for that long already."""

    def __init__(self):
        self.start = time.monotonic()

    @property
    def t(self) -> float:
        return PREWARM_MS + (time.monotonic() - self.start) * 1000


def make_handler(key: str, dead: bool, new_clock=RealClock):
    async def handler(ws) -> None:
        async def send(message: dict) -> None:
            await ws.send(json.dumps(message))

        async for raw in ws:
            try:
                m = json.loads(raw)
            except ValueError:
                continue
            if not isinstance(m, dict):
                continue
            if m.get("cmd") == "hello":
                await send({"type": "hello", "id": DEVICE_ID, "fw": "fake", "pulse": True, "gyro": False,
                            "touch": False, "camera": False, "ir": False, "leds": False, "sim": True})
            elif m.get("cmd") == "start":
                start = parse_start(m)
                if start is None:
                    continue  # a malformed nonce or ctx is never signed
                clock = new_clock()
                body = ScriptedBody(clock, pulse=not dead, reacts=not dead)
                sleep = getattr(clock, "sleep", asyncio.sleep)
                check = Check(key=key, device_id=DEVICE_ID, body=body, send=send, now_ms=lambda: clock.t, sleep=sleep)
                await send(await check.run(*start))

    return handler


async def main() -> None:
    from websockets.asyncio.server import serve  # not needed by the tests

    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--dead", action="store_true")
    args = parser.parse_args()
    key = os.environ.get("DEVICE_KEY") or "dev-device-key-change-me"

    print(f"Fake Pulse device on ws://127.0.0.1:{args.port} ({'dead' if args.dead else 'alive'})")
    async with serve(make_handler(key, args.dead), "127.0.0.1", args.port):
        await asyncio.Future()


if __name__ == "__main__":
    asyncio.run(main())
