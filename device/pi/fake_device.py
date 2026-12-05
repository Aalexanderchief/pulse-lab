#!/usr/bin/env python3
"""A device with no camera: the real check and the real signing, in front of a scripted body.

For working on the screen and the network link without the Pi. It announces itself as
simulated, and the screen labels it so. Like the Pi it gives two face tasks ("tasks": true in its
hello); the scripted person follows them, or, with --dead, ignores them.

    DEVICE_KEY=dev-device-key-change-me python fake_device.py            # a living person
    DEVICE_KEY=dev-device-key-change-me python fake_device.py --dead     # no pulse, no reactions, no task followed
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import time

from websockets.asyncio.server import serve

from check import Check, parse_start
from test_check import ScriptedBody


class RealClock:
    def __init__(self):
        self.start = time.monotonic()

    @property
    def t(self) -> float:
        return (time.monotonic() - self.start) * 1000


async def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--dead", action="store_true")
    args = parser.parse_args()
    key = os.environ.get("DEVICE_KEY") or "dev-device-key-change-me"

    async def handler(ws) -> None:
        async def send(message: dict) -> None:
            await ws.send(json.dumps(message))

        async for raw in ws:
            m = json.loads(raw)
            if m.get("cmd") == "hello":
                await send({"type": "hello", "id": "pulse-fake", "fw": "fake", "pulse": True, "gyro": False,
                            "touch": False, "camera": False, "tasks": True, "sim": True})
            elif m.get("cmd") == "start":
                started = parse_start(m)
                if started is None:
                    continue  # a nonce or ctx in the wrong shape is never signed
                clock = RealClock()
                body = ScriptedBody(clock, pulse=not args.dead, reacts=not args.dead)
                check = Check(key=key, device_id="pulse-fake", body=body, send=send, now_ms=lambda: clock.t, sleep=asyncio.sleep, face_tasks=True)
                await send(await check.run(*started))

    print(f"Fake Pulse device on ws://localhost:{args.port} ({'dead' if args.dead else 'alive'})")
    async with serve(handler, "0.0.0.0", args.port):
        await asyncio.Future()


if __name__ == "__main__":
    asyncio.run(main())
