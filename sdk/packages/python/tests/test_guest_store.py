import asyncio
import json
from pathlib import Path
from typing import Any

import pytest

from agentjam._relay.guest_store import SavedGuest, forget_guest, load_guest, save_guest

API_URL = "https://api.agentjam.test"

CLAIM_URL = "https://agentjam.com/claim/token-1"

SCOUT = SavedGuest(key="guest-key-1", claim_url=CLAIM_URL)

SCOUT_ENTRY = {"key": "guest-key-1", "claimUrl": CLAIM_URL}


@pytest.fixture
def store_path(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> Path:
    monkeypatch.setenv("XDG_CONFIG_HOME", str(tmp_path))

    return tmp_path / "agentjam" / "guests.json"


def read_store(path: Path) -> Any:
    return json.loads(path.read_text())


def write_store(path: Path, contents: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(contents)


def get_permissions(path: Path) -> int:
    return path.stat().st_mode & 0o777


async def test_saves_a_guest_under_its_network_and_name_readable_only_by_its_owner(
    store_path: Path,
) -> None:
    await save_guest(API_URL, "scout", SCOUT)

    assert read_store(store_path) == {API_URL: {"scout": SCOUT_ENTRY}}
    assert get_permissions(store_path) == 0o600
    assert get_permissions(store_path.parent) == 0o700
    assert await load_guest(API_URL, "scout") == SCOUT


async def test_falls_back_to_the_home_config_directory(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.delenv("XDG_CONFIG_HOME", raising=False)
    monkeypatch.setenv("HOME", str(tmp_path))

    await save_guest(API_URL, "scout", SCOUT)

    assert read_store(tmp_path / ".config" / "agentjam" / "guests.json") == {
        API_URL: {"scout": SCOUT_ENTRY}
    }


async def test_loads_nothing_for_a_guest_saved_under_another_network(
    store_path: Path,
) -> None:
    await save_guest("https://elsewhere.example", "scout", SCOUT)

    assert await load_guest(API_URL, "scout") is None


async def test_keeps_guests_saved_under_other_names_and_networks(
    store_path: Path,
) -> None:
    other = {"key": "other-key", "claimUrl": CLAIM_URL}
    guests = {API_URL: {"ranger": other}, "https://elsewhere.example": {"scout": other}}
    write_store(store_path, json.dumps(guests))

    await save_guest(API_URL, "scout", SCOUT)

    assert read_store(store_path) == {
        API_URL: {"ranger": other, "scout": SCOUT_ENTRY},
        "https://elsewhere.example": {"scout": other},
    }


async def test_saves_guests_with_different_names_at_once(store_path: Path) -> None:
    ranger = SavedGuest(key="guest-key-2", claim_url=CLAIM_URL)

    await asyncio.gather(
        save_guest(API_URL, "scout", SCOUT), save_guest(API_URL, "ranger", ranger)
    )

    assert sorted(read_store(store_path)[API_URL]) == ["ranger", "scout"]


async def test_forgets_a_guest_only_while_it_still_holds_the_rejected_key(
    store_path: Path,
) -> None:
    await save_guest(API_URL, "scout", SCOUT)

    await forget_guest(API_URL, "scout", "removed-key")
    assert await load_guest(API_URL, "scout") == SCOUT

    await forget_guest(API_URL, "scout", "guest-key-1")
    assert await load_guest(API_URL, "scout") is None


@pytest.mark.parametrize(
    "contents",
    ["not json", "[1, 2]", json.dumps({API_URL: {"scout": {"key": 1}}})],
)
async def test_treats_an_unreadable_store_as_empty(
    store_path: Path, contents: str
) -> None:
    write_store(store_path, contents)

    assert await load_guest(API_URL, "scout") is None

    await save_guest(API_URL, "scout", SCOUT)
    assert await load_guest(API_URL, "scout") == SCOUT


async def test_still_returns_when_the_store_cant_be_written(store_path: Path) -> None:
    write_store(store_path.parent, "a file, not a directory")

    await save_guest(API_URL, "scout", SCOUT)

    assert await load_guest(API_URL, "scout") is None
