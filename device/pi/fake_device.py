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

from check import Check, parse_start
from test_check import ScriptedBody


class RealClock:
    def __init__(self):
        self.start = time.monotonic()

    @property
    def t(self) -> float:
        return (time.monotonic() - self.start) * 1000


def make_handler(key: str, dead: bool, new_clock=RealClock):
    """The WebSocket handler, apart from the server so the tests can drive it."""

    async def handler(ws) -> None:
        async def send(message: dict) -> None:
            await ws.send(json.dumps(message))

        async for raw in ws:
            try:
                m = json.loads(raw)
            except ValueError:
                continue  # not JSON: ignored, like any message the device does not know
            if not isinstance(m, dict):
                continue
            if m.get("cmd") == "hello":
                await send({"type": "hello", "id": "pulse-fake", "fw": "fake", "pulse": True, "gyro": False,
                            "touch": False, "camera": False, "tasks": True, "sim": True})
            elif m.get("cmd") == "start":
                started = parse_start(m)
                if started is None:
                    continue  # a nonce or ctx in the wrong shape is never signed
                clock = new_clock()
                body = ScriptedBody(clock, pulse=not dead, reacts=not dead)
                sleep = getattr(clock, "sleep", asyncio.sleep)
                check = Check(key=key, device_id="pulse-fake", body=body, send=send, now_ms=lambda: clock.t, sleep=sleep, face_tasks=True)
                await send(await check.run(*started))

    return handler


async def main() -> None:
    from websockets.asyncio.server import serve  # not needed by the tests

    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--dead", action="store_true")
    args = parser.parse_args()
    key = os.environ.get("DEVICE_KEY") or "dev-device-key-change-me"
    # Only this computer may connect: a stand-in has no business on the network.
    print(f"Fake Pulse device on ws://127.0.0.1:{args.port} ({'dead' if args.dead else 'alive'})")
    async with serve(make_handler(key, args.dead), "127.0.0.1", args.port):
        await asyncio.Future()


if __name__ == "__main__":
    asyncio.run(main())
