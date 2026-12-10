"""vid: the studio's command line, for what an edit needs beyond ffmpeg and a text editor.

It prepares footage (ingest, cut, words), makes shots and what they layer (new, matte, plate),
looks at them without rendering (check, probe, snap, strip), finishes the film (render, assemble,
captions, gate), and keeps the project for later (pack, unpack). Run `vid <command> --help` for a
command's options.
"""

import argparse
import sys
from pathlib import Path

import assemble
import check
import footage
import matte
import plate
import project
import shot
from common import BASE, OUT, PROJECT, fail, main, probe, relative, studio_fonts
from sheet import MAX_FRAMES, spread, strip


def times(text):
    return [float(part) for part in text.split(",") if part.strip()]


def command(commands, name, summary, *arguments):
    parser = commands.add_parser(name, help=summary, description=summary)

    for flags, options in arguments:
        parser.add_argument(*flags, **options)

    return parser


def parse():
    """Declares every command and reads the one that was run."""

    parser = argparse.ArgumentParser(prog="vid", description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(dest="command", required=True, metavar="command")
    shot_id = (["id"], {"help": "the shot's name"})

    command(
        commands, "ingest", "Normalize an upload, find its words, faces and camera shots, and start matting it.",
        (["upload"], {"nargs": "?"}),
        (["--pack"], {"type": Path, "help": "the project to be unpacked onto it, whose analysis of the footage is reused"}),
        (["--canvas"], {"help": "start from a blank canvas of WIDTHxHEIGHT instead of an upload, such as 1920x1080"}),
        (["--seconds"], {"type": float, "help": "how long the canvas runs"}),
    )
    command(
        commands, "cut", "Rebuild the base from the spans of the source to keep. Shots made before it must be made again.",
        (["--keep"], {"help": 'spans of the source in seconds, such as "0-12.4,15.1-80"'}),
        (["--reset"], {"action": "store_true", "help": "go back to the whole source"}),
    )
    command(
        commands, "words", "Print what is said in the base and when, a phrase per line.",
        (["--from"], {"dest": "start", "type": float, "default": 0.0}),
        (["--to"], {"dest": "end", "type": float}),
        (["--find"], {"help": "print only where this phrase is said"}),
    )
    command(
        commands, "new", "Make a shot over a span of the base from a starter composition.",
        shot_id,
        (["--start"], {"type": float, "required": True, "help": "seconds of the base"}),
        (["--end"], {"type": float, "required": True}),
        (["--starter"], {"default": shot.DEFAULT_STARTER, "help": "skill/name of a starter composition"}),
        (["--overlay"], {"action": "store_true", "help": "a transparent layer over whatever is under it, instead of replacing the span"}),
        (["--force"], {"action": "store_true", "help": "replace a shot that exists"}),
        (["--keep-page"], {"action": "store_true", "help": "move a shot that exists onto the span, keeping its page"}),
        (["--clip"], {"help": "a clip in clips.json the shot belongs to alone: an overlay at the clip's size, inside its span"}),
    )
    command(commands, "matte", "Cut the speaker out of a shot's frames: cutout.webm to layer over graphics, and matte.mp4.", shot_id)
    command(
        commands, "plate", "Make a treated copy of a shot's plate, with the speaker left out of the blur.",
        shot_id,
        (["--name"], {"required": True, "help": "the copy is plate-<name>.mp4"}),
        (["--blur"], {"type": float, "default": 0.0, "help": "blur radius in pixels"}),
        (["--dim"], {"type": float, "default": 0.0, "help": "0 to 1"}),
        (["--desaturate"], {"type": float, "default": 0.0, "help": "0 to 1"}),
        (["--tint"], {"help": 'a colour washed over it, such as "#101418:0.4"'}),
        (["--subject"], {"action": "store_true", "help": "put the sharp speaker back over the treated background"}),
    )
    command(
        commands, "check", "Check a shot without rendering it: contract, HyperFrames' checks, frame, tokens and expectations.",
        shot_id,
        (["--expect"], {"action": "append", "default": [], "metavar": "TEXT[|TEXT...][@SECONDS]", "help": "text that must be fully visible, all at once"}),
        (["--at"], {"type": times, "help": "seconds of the shot to sample instead of an even spread"}),
    )
    command(
        commands, "probe", "Print the text a shot shows at given times, with its box, colour, font and how visible it is.",
        shot_id,
        (["--at"], {"type": times, "help": "seconds of the shot; an even spread by default"}),
    )
    command(
        commands, "snap", "Capture frames of a shot's composition into one sheet to view.",
        shot_id,
        (["--at"], {"type": times, "help": "seconds of the shot, such as 0.4,1.2,2"}),
        (["--frames"], {"type": int, "help": f"how many frames to spread over the span, up to {MAX_FRAMES}"}),
        (["--from"], {"dest": "start", "type": float}),
        (["--to"], {"dest": "end", "type": float}),
    )
    command(
        commands, "strip", "Tile frames of any video into one sheet to view.",
        (["video"], {"help": "a path, or base, final or draft"}),
        (["--at"], {"type": times}),
        (["--frames"], {"type": int, "default": 8}),
        (["--from"], {"dest": "start", "type": float, "default": 0.0}),
        (["--to"], {"dest": "end", "type": float}),
        (["--output"], {"type": Path}),
    )
    command(
        commands, "render", "Render a shot at full size.",
        shot_id,
        (["--draft"], {"action": "store_true", "help": "faster and rougher, for judging motion"}),
    )
    command(
        commands, "assemble", "Join the base and the shots' renders into out/final.mp4, and cut the clips clips.json lists into out/clips/.",
        (["--draft"], {"action": "store_true", "help": "accept draft renders and write out/draft.mp4"}),
        (["--skip-unrendered"], {"action": "store_true", "help": "leave out shots with no current render instead of refusing"}),
    )
    command(
        commands, "composite", "Lay a transparent layer over a video.",
        (["video"], {"type": Path}),
        (["layer"], {"type": Path}),
        (["--at"], {"type": float, "default": 0.0}),
        (["--output"], {"type": Path, "required": True}),
    )
    command(
        commands, "captions", "Write out/captions.srt from what is said in the base.",
        (["--words"], {"type": int, "default": 8}),
        (["--seconds"], {"type": float, "default": 3.5}),
    )
    command(
        commands, "gate", "Measure the finished video and its clips: length, blank or frozen stretches, loudness.",
        (["video"], {"nargs": "?", "type": Path}),
    )
    command(commands, "status", "Show the base, the shots and how far each has got.")
    command(commands, "fonts", "List the font families a shot can set type in.")
    command(
        commands, "pack", "Write the project into one zip: everything the edit made, without what is derived from the footage.",
        (["--output"], {"type": Path, "help": "the zip; out/edit-project.zip by default"}),
    )
    command(commands, "unpack", "Lay a packed project over freshly ingested footage, with its cut and every shot.", (["pack"], {"type": Path}))
    command(commands, "restore", "Derive every shot's plate, cutout and treated plates again.")

    return parser.parse_args()


def named_video(name):
    known = {"base": BASE, "final": OUT / "final.mp4", "draft": OUT / "draft.mp4"}
    path = known.get(name) or (Path(name) if Path(name).is_absolute() else Path.cwd() / name)

    if not path.exists():
        fail(f"There is no video at {name}")

    return path


def run_strip(arguments):
    video = named_video(arguments.video)
    end = arguments.end or probe(video)["duration"]
    output = arguments.output or PROJECT / "out" / "strips" / f"{video.stem}-{arguments.start:g}-{end:g}.jpg"

    strip(video, arguments.at or spread(arguments.start, end, arguments.frames), output)
    print(f"view: {relative(output)}")


def dispatch():
    arguments = parse()

    match arguments.command:
        case "ingest" if arguments.canvas:
            footage.ingest_canvas(arguments.canvas, arguments.seconds or fail("Pass --seconds with --canvas"), arguments.pack)
        case "ingest":
            footage.ingest(arguments.upload or fail("Pass the upload to ingest, or --canvas"), arguments.pack)
        case "cut" if arguments.reset:
            footage.uncut()
        case "cut":
            footage.cut(arguments.keep or fail("Pass --keep or --reset"))
        case "words":
            footage.print_words(arguments.start, arguments.end, arguments.find)
        case "new":
            shot.new(
                arguments.id, arguments.start, arguments.end, arguments.starter, arguments.overlay, arguments.force, arguments.keep_page, arguments.clip
            )
        case "matte":
            matte.cutout(arguments.id)
        case "plate":
            shot.ready(arguments.id)
            plate.make(arguments.id, arguments.name, arguments.blur, arguments.dim, arguments.desaturate, arguments.tint, arguments.subject)
        case "check":
            shot.ready(arguments.id)
            sys.exit(0 if check.check(arguments.id, arguments.expect, arguments.at) else 1)
        case "probe":
            shot.ready(arguments.id)
            check.report(arguments.id, arguments.at)
        case "snap":
            shot.ready(arguments.id)
            shot.snap(arguments.id, arguments.at, arguments.frames, arguments.start, arguments.end)
        case "strip":
            run_strip(arguments)
        case "render":
            shot.ready(arguments.id)
            shot.render(arguments.id, arguments.draft)
        case "assemble":
            assemble.assemble(arguments.draft, arguments.skip_unrendered)
        case "composite":
            assemble.composite(arguments.video, arguments.layer, arguments.at, arguments.output)
        case "captions":
            assemble.captions(arguments.words, arguments.seconds)
        case "gate":
            sys.exit(0 if assemble.gate(arguments.video) else 1)
        case "status":
            shot.status()
        case "fonts":
            print(", ".join(studio_fonts()))
        case "pack":
            project.pack(arguments.output)
        case "unpack":
            project.unpack(arguments.pack)
        case "restore":
            shot.restore()


if __name__ == "__main__":
    main(dispatch)
