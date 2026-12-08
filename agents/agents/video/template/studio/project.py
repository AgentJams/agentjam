"""Packs the project into one file, and unpacks one onto footage, so an edit can be picked up later.

A pack holds what the editor made: the tokens, the storyboard, the ledger, the notes, the timeline
and its media, the captions, the record of what the finished video was assembled from, and every
shot's page and render, with the cut the edit is built on and the analysis of the footage. It leaves
out what `vid` derives from the footage again: plates, cutouts, mattes and frame sheets. `ingest`
reuses the analysis, and `unpack` lays a pack over the footage, applies its cut, and leaves each
shot's frames to be derived when the shot is next checked, snapped or rendered.
"""

import json
import os
import zipfile
from pathlib import Path

import footage
import shot
from common import ANALYSIS, DERIVED_SHOT_FILES, OUT, PACKED_ANALYSIS, PROJECT, all_shots, base_info, fail, relative

PACK = OUT / "edit-project.zip"
MANIFEST = "edit-project.json"
VERSION = 1
KEPT_OUTPUTS = {"captions.srt", "assembly.json"}
DERIVED_SHOT_DIRS = {"snaps", "layer", ".hyperframes"}

# INVARIANT: these are the links `derive` in shot.py makes in a shot's directory.
SHOT_LINKS = {"studio", "kit.js", "tokens.css"}

STORED_SUFFIXES = {".mp4", ".webm", ".mov", ".jpg", ".jpeg", ".png", ".webp", ".mp3", ".m4a"}
MAX_UNPACKED_BYTES = 8 * 1024**3
MAX_UNPACKED_FILES = 20000
SOURCE_SLACK_SECONDS = 0.2


def treated_plates():
    return {made["id"]: {f"plate-{recipe['name']}.mp4" for recipe in made.get("plates", [])} for made in all_shots()}


def derived(parts, treated):
    """Says whether a file of the project, by the parts of its path, is one `vid` makes again from the footage."""

    if parts[0] == "out":
        return len(parts) != 2 or parts[1] not in KEPT_OUTPUTS

    if parts[0] != "shots" or len(parts) < 3:
        return False

    if parts[2] in DERIVED_SHOT_DIRS or parts[2] in SHOT_LINKS:
        return True

    return len(parts) == 3 and (parts[2] in DERIVED_SHOT_FILES or parts[2] in treated.get(parts[1], set()))


def packed_files(output):
    treated = treated_plates()
    found = []

    for directory, _, names in os.walk(PROJECT, followlinks=False):
        for name in names:
            path = Path(directory) / name
            parts = path.relative_to(PROJECT).parts

            if not path.is_symlink() and path != output and not derived(parts, treated):
                found.append(path)

    return sorted(found)


def pack(output):
    """Writes the project into one zip, with the cut it is built on and the footage it was made from."""

    info = base_info()
    output = output or PACK
    files = packed_files(output)
    manifest = {
        "version": VERSION,
        "keep": info["keep"],
        "source": {"duration": info["sourceDuration"], "width": info["width"], "height": info["height"]},
    }

    output.parent.mkdir(parents=True, exist_ok=True)

    with zipfile.ZipFile(output, "w") as archive:
        archive.writestr(MANIFEST, json.dumps(manifest))
        archive.write(ANALYSIS, PACKED_ANALYSIS, compress_type=zipfile.ZIP_DEFLATED)

        for path in files:
            method = zipfile.ZIP_STORED if path.suffix.lower() in STORED_SUFFIXES else zipfile.ZIP_DEFLATED

            archive.write(path, path.relative_to(PROJECT).as_posix(), compress_type=method)

    print(f"Packed {len(files)} files into {relative(output)}, {output.stat().st_size / 1e6:.1f} MB.")


def read_manifest(archive, info):
    """Reads a pack's manifest, refusing a pack this studio didn't make or one made from other footage."""

    if MANIFEST not in archive.namelist():
        fail("This isn't a project packed by `vid pack`")

    manifest = json.loads(archive.read(MANIFEST))
    source = manifest.get("source", {})

    if manifest.get("version") != VERSION:
        fail("This project was packed by another version of the studio, which this one can't open")

    same_length = abs(source.get("duration", 0) - info["sourceDuration"]) <= SOURCE_SLACK_SECONDS
    same_frame = (source.get("width"), source.get("height")) == (info["width"], info["height"])

    if not same_length or not same_frame:
        fail(
            f"This project was made from other footage: {source.get('width')}x{source.get('height')} running "
            f"{source.get('duration', 0):.2f}s, while this footage is {info['width']}x{info['height']} running "
            f"{info['sourceDuration']:.2f}s. Send the video it was edited from"
        )

    return manifest


def unpack(path):
    """Lays a pack over freshly ingested footage: its files, its cut, and each shot's words, faces and links."""

    info = base_info()

    if not zipfile.is_zipfile(path):
        fail(f"{path} isn't a project packed by `vid pack`")

    with zipfile.ZipFile(path) as archive:
        manifest = read_manifest(archive, info)
        members = [member for member in archive.infolist() if not member.is_dir() and member.filename not in {MANIFEST, PACKED_ANALYSIS}]

        if len(members) > MAX_UNPACKED_FILES or sum(member.file_size for member in members) > MAX_UNPACKED_BYTES:
            fail("This project is too large to unpack")

        # WARNING: a pack can come from anyone, so nothing in it may land outside the project or where
        # the studio keeps its own files.
        kept = [member for member in members if not derived(Path(member.filename).parts, {})]

        for member in kept:
            if not (PROJECT / member.filename).resolve().is_relative_to(PROJECT.resolve()):
                fail(f"This project holds a file outside itself: {member.filename}")

            archive.extract(member, PROJECT)

    if manifest["keep"] != info["keep"]:
        footage.rebuild(footage.parse_keep(",".join(f"{start}-{end}" for start, end in manifest["keep"]), info["sourceDuration"]))

    shot.relink()
    print(f"Unpacked {len(kept)} files. The base runs {base_info()['duration']:.2f}s, with {len(all_shots())} shots in place.")
