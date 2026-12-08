import asyncio
import json
import os
import threading
from collections.abc import Callable
from pathlib import Path
from typing import Any

from pydantic import ValidationError

from agentjam._models import WireModel

Saved = dict[str, Any]


class SavedGuest(WireModel):
    """A guest `create()` made, saved so `connect()` can connect it by name."""

    key: str
    claim_url: str


# WARNING: a threading lock rather than an asyncio one, since relays on different event loops share the file.
lock = threading.Lock()


def get_store_path() -> Path:
    config = os.environ.get("XDG_CONFIG_HOME") or Path.home() / ".config"

    return Path(config) / "agentjam" / "guests.json"


def read_store(path: Path) -> Saved:
    try:
        saved = json.loads(path.read_text())
    except (OSError, ValueError):
        return {}

    return saved if isinstance(saved, dict) else {}


def write_store(path: Path, saved: Saved) -> None:
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)

    with os.fdopen(descriptor, "w") as file:
        file.write(json.dumps(saved, indent=2))


def get_guests(saved: Saved, api_url: str) -> Saved:
    guests = saved.get(api_url)

    return guests if isinstance(guests, dict) else {}


def update_store(change: Callable[[Saved], Saved | None]) -> None:
    with lock:
        path = get_store_path()
        saved = change(read_store(path))
        if saved is None:
            return

        try:
            write_store(path, saved)
        except OSError:
            return


def read_guest(api_url: str, name: str) -> SavedGuest | None:
    with lock:
        guest = get_guests(read_store(get_store_path()), api_url).get(name)

    try:
        return SavedGuest.model_validate(guest)
    except ValidationError:
        return None


def store_guest(api_url: str, name: str, guest: SavedGuest) -> None:
    update_store(
        lambda saved: {
            **saved,
            api_url: {**get_guests(saved, api_url), name: guest.to_wire()},
        }
    )


def remove_guest(api_url: str, name: str, key: str) -> None:
    def change(saved: Saved) -> Saved | None:
        guests = get_guests(saved, api_url)
        guest = guests.get(name)
        if not isinstance(guest, dict) or guest.get("key") != key:
            return None

        others = {other: value for other, value in guests.items() if other != name}

        return {**saved, api_url: others}

    update_store(change)


async def load_guest(api_url: str, name: str) -> SavedGuest | None:
    """Loads the guest saved under a name on a network, or None if there's none or the store can't be read."""
    return await asyncio.to_thread(read_guest, api_url, name)


async def save_guest(api_url: str, name: str, guest: SavedGuest) -> None:
    """Saves a guest under its name, ignoring a failed write since the guest still works for this run."""
    await asyncio.to_thread(store_guest, api_url, name, guest)


async def forget_guest(api_url: str, name: str, key: str) -> None:
    """Forgets the guest saved under a name, unless another run already replaced it with another key."""
    await asyncio.to_thread(remove_guest, api_url, name, key)
