"""In-memory playback rooms. TLS terminates at the reverse proxy."""
import asyncio
import json
import math
import os
import re
import secrets
import time
from dataclasses import dataclass, field
from urllib.parse import urlsplit

from websockets.asyncio.server import broadcast, serve
from websockets.exceptions import ConnectionClosed

ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
ROOM_TTL = 300
MAX_ROOMS = 128


def number(value, low, high):
    if type(value) not in (float, int) or not low <= value <= high or not math.isfinite(value):
        raise ValueError("bad number")
    return value


def playback(message):
    if type(message.get("playing")) is not bool:
        raise ValueError("bad playback")
    rate = number(message["rate"], 0.0625, 16)
    position = number(message["position"], 0, 1e8)
    if message["playing"]:
        position += rate * number(message.get("delay", 0), 0, 2)
    return dict(position=position, rate=rate, playing=message["playing"])


def invitation(message):
    url = message.get("url")
    if not url:
        return {}
    if not isinstance(url, str) or len(url) > 3072 or not url.isascii():
        raise ValueError("invalid URL")
    parts = urlsplit(url)
    if parts.scheme not in ("http", "https") or not parts.hostname or parts.username is not None:
        raise ValueError("invalid origin")
    return {"url": url, "duration": number(message["duration"], 0.001, 1e8)}


@dataclass
class Room:
    state: dict
    link: dict
    owner: str
    capacity: int = 3
    at: float = field(default_factory=time.monotonic)
    clients: dict = field(default_factory=dict)
    empty_since: float | None = None

    def snapshot(self, kind, **extra):
        position = self.state["position"]
        if self.state["playing"]:
            position += (time.monotonic() - self.at) * self.state["rate"]
        return json.dumps({**self.state, "position": position, "type": kind,
                           "count": len(self.clients), "capacity": self.capacity, **extra})

    def announce(self):
        broadcast(self.clients.values(), self.snapshot("state"))


rooms = {}


def parse(raw):
    msg = json.loads(raw)
    if not isinstance(msg, dict):
        raise ValueError("expected object")
    return msg


async def connection(ws):
    room = None
    client = None
    try:
        if ws.request.path != "/playsync/ws":
            await ws.close(4000, "path")
            return
        hello = parse(await asyncio.wait_for(ws.recv(), 8))
        client = hello["client"]
        if not re.fullmatch(r"[0-9a-f-]{36}", client):
            raise ValueError("bad client")
        if hello["type"] == "create":
            if len(rooms) >= MAX_ROOMS:
                await ws.close(4003, "busy")
                return
            code = "".join(secrets.choice(ALPHABET) for _ in range(12))
            while code in rooms:
                code = "".join(secrets.choice(ALPHABET) for _ in range(12))
            room = rooms[code] = Room(playback(hello), invitation(hello), client)
        elif hello["type"] == "join":
            code = hello["code"]
            room = rooms.get(code)
            if room is None:
                await ws.close(4001, "missing")
                return
            if client not in room.clients and len(room.clients) >= room.capacity:
                await ws.close(4002, "full")
                return
        else:
            raise ValueError("expected handshake")

        old = room.clients.get(client)
        room.clients[client] = ws
        room.empty_since = None
        if old:
            asyncio.create_task(old.close(4004, "replaced"))
        link = room.link if hello.get("follow") is True and hello["type"] == "join" else {}
        await ws.send(room.snapshot("welcome", code=code, owner=client == room.owner, **link))
        room.announce()
        credit, last = 40, time.monotonic()
        async for raw in ws:
            if room.clients.get(client) is not ws:
                break
            now = time.monotonic()
            credit = min(40, credit + (now - last) * 15) - 1
            last = now
            if credit < 0:
                await ws.close(4005, "rate")
                break
            msg = parse(raw)
            if msg["type"] == "set":
                room.state = playback(msg)
                room.at = now
                room.announce()
            elif msg["type"] == "capacity":
                value = msg.get("capacity")
                if client != room.owner or type(value) is not int or not max(2, len(room.clients)) <= value <= 10:
                    await ws.send(room.snapshot("capacityRejected"))
                else:
                    room.capacity = value
                    broadcast(room.clients.values(), room.snapshot("capacity"))
            elif msg["type"] == "ping":
                await ws.send(room.snapshot("pong", sent=number(msg["sent"], 0, 1e14)))
            else:
                raise ValueError("bad type")
    except ConnectionClosed:
        pass
    except (ValueError, KeyError, TypeError, RecursionError, TimeoutError):
        await ws.close(4000, "invalid message")
    finally:
        if room and room.clients.get(client) is ws:
            del room.clients[client]
            if not room.clients:
                room.empty_since = time.monotonic()
            else:
                room.announce()


async def main():
    port = int(os.getenv("PORT", "18743"))
    async with serve(connection, "127.0.0.1", port,
                     origins=[re.compile(r"chrome-extension://[a-p]{32}")],
                     max_size=4096, max_queue=8, compression=None, server_header=None,
                     ping_interval=15, ping_timeout=15, close_timeout=3) as server:
        print("PlaySync listening on", server.sockets[0].getsockname()[1], flush=True)
        while True:
            await asyncio.sleep(10)
            for code, room in list(rooms.items()):
                if room.empty_since is not None and time.monotonic() - room.empty_since > ROOM_TTL:
                    del rooms[code]


if __name__ == "__main__":
    asyncio.run(main())
