import json
import re
import shutil
import subprocess
import tempfile
import unittest
from contextlib import redirect_stdout
from io import StringIO
from pathlib import Path
from unittest import mock

from support import FPS, base, face

import clips
from common import Problem, probe, timestamp

HAS_FFMPEG = shutil.which("ffmpeg") is not None and shutil.which("ffprobe") is not None


def clip(**changes):
    return {"name": "teaser", "start": 2, "end": 8, **changes}


def crossing(start, end, first, last, wobble=0.0):
    """Face samples five times a second, moving from one centre to another, each a little off the line."""

    count = int(round((end - start) * 5))

    return [
        face(start + index / 5, first + (last - first) * index / count + (wobble if index % 2 else -wobble))
        for index in range(count + 1)
    ]


def evaluate(expression, frame):
    return eval(expression, {"__builtins__": {}}, {"gte": lambda a, b: float(a >= b), "lt": lambda a, b: float(a < b), "n": frame})


class ParseTest(unittest.TestCase):
    def test_reads_each_clip_onto_frames_with_the_size_it_is_cut_at(self):
        parsed = clips.parse([clip(start=2.01, aspect="9:16"), {"name": "recap", "start": 5, "end": 30, "focus": 0.25}], base())

        self.assertEqual(
            parsed,
            [
                {"name": "teaser", "start": 2.0, "end": 8.0, "aspect": "9:16", "focus": "face", "width": 608, "height": 1080},
                {"name": "recap", "start": 5.0, "end": 20.0, "aspect": None, "focus": 0.25, "width": 1920, "height": 1080},
            ],
        )

    def test_lets_clips_overlap_and_come_in_any_order(self):
        parsed = clips.parse([clip(name="late", start=10, end=18), clip(name="early", start=1, end=12)], base())

        self.assertEqual([entry["name"] for entry in parsed], ["late", "early"])

    def test_refuses_what_a_clip_cant_be(self):
        refusals = {
            "a list of clips": {"name": "teaser"},
            f"at most {clips.MAX_CLIPS} clips": [clip(name=f"clip-{index}") for index in range(clips.MAX_CLIPS + 1)],
            "lowercase letters, digits and dashes": [clip(name="Teaser Cut")],
            "names teaser twice": [clip(), clip()],
            "doesn't take speed": [clip(speed=2)],
            "start and end in seconds": [clip(start="2s")],
            "start before its end": [clip(start=8, end=2)],
            "inside the base": [clip(start=25, end=30)],
            f"at least {clips.MIN_CLIP_SECONDS:g}s": [clip(start=2, end=2.5)],
            "an aspect such as 9:16": [clip(aspect="9x16")],
            "between 1:4 and 4:1": [clip(aspect="1:9")],
            'focus is "face" or a number from 0 to 1': [clip(focus=1.5)],
        }

        for message, raw in refusals.items():
            with self.subTest(message), self.assertRaisesRegex(Problem, re.escape(message)):
                clips.parse(raw, base())


class LoadTest(unittest.TestCase):
    def setUp(self):
        self.folder = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.folder)
        patcher = mock.patch.object(clips, "CLIPS_FILE", self.folder / "clips.json")
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_has_no_clips_without_clips_json(self):
        self.assertEqual(clips.load(base()), [])

    def test_finds_a_clip_by_name_and_names_the_others_when_it_cant(self):
        (self.folder / "clips.json").write_text(json.dumps([clip(), clip(name="recap", start=9, end=19)]))

        self.assertEqual(clips.find("recap", base())["start"], 9)

        with self.assertRaisesRegex(Problem, "There is no clip named outro in clips.json. Clips: teaser, recap"):
            clips.find("outro", base())

    def test_reports_clips_json_that_isnt_json(self):
        (self.folder / "clips.json").write_text("[{name: teaser}]")

        with self.assertRaisesRegex(Problem, "clips.json isn't JSON"):
            clips.load(base())


class CropSizeTest(unittest.TestCase):
    def test_takes_the_largest_crop_of_the_shape_at_full_resolution(self):
        self.assertEqual(clips.crop_size(1920, 1080, "9:16"), (608, 1080))
        self.assertEqual(clips.crop_size(1920, 1080, "1:1"), (1080, 1080))
        self.assertEqual(clips.crop_size(1920, 1080, "4:5"), (864, 1080))
        self.assertEqual(clips.crop_size(1080, 1920, "16:9"), (1080, 608))
        self.assertEqual(clips.crop_size(1920, 1080, "16:9"), (1920, 1080))
        self.assertEqual(clips.crop_size(1920, 1080, None), (1920, 1080))


class CropPathTest(unittest.TestCase):
    def path(self, faces, **changes):
        info = base(faces, **{key: changes.pop(key) for key in ("width", "height") if key in changes})
        [parsed] = clips.parse([clip(**{"aspect": "9:16", **changes})], info)

        return clips.crop_path(parsed, info)

    def test_follows_a_face_across_the_frame_smoothly_through_noisy_samples(self):
        positions, tracked = self.path(crossing(1.5, 8.5, 0.2, 0.8, wobble=0.01))
        lefts = [x for x, _ in positions]
        steps = [after - before for before, after in zip(lefts, lefts[1:])]

        self.assertTrue(tracked)
        self.assertEqual(len(positions), 6 * FPS)
        self.assertTrue(all(y == 0 for _, y in positions))
        self.assertTrue(all(0 <= x <= 1920 - 608 for x in lefts))
        self.assertTrue(all(step >= 0 for step in steps), "the crop never steps back while the face moves one way")
        self.assertLessEqual(max(steps), 12)
        self.assertLess(abs(lefts[len(lefts) // 2] - (0.5 * 1920 - 304)), 80)

    def test_holds_still_while_the_face_only_wobbles(self):
        positions, tracked = self.path(crossing(0, 10, 0.55, 0.55, wobble=0.012))

        self.assertTrue(tracked)
        self.assertEqual(len(set(positions)), 1)

    def test_keeps_the_crop_inside_the_frame_when_the_face_is_at_its_edge(self):
        positions, _ = self.path(crossing(0, 10, 0.03, 0.03))

        self.assertEqual(set(positions), {(0, 0)})

    def test_crops_the_centre_without_a_face_and_where_focus_says_with_one(self):
        self.assertEqual(self.path([]), ([(656, 0)] * (6 * FPS), False))
        self.assertEqual(set(self.path(crossing(0, 10, 0.5, 0.5), focus=0)[0]), {(0, 0)})
        self.assertEqual(self.path(crossing(0, 10, 0.5, 0.5), focus=1), ([(1312, 0)] * (6 * FPS), False))

    def test_moves_down_a_tall_frame_for_a_wide_clip(self):
        positions, tracked = self.path(crossing(0, 10, 0.5, 0.5), width=1080, height=1920, aspect="16:9")

        self.assertTrue(tracked)
        self.assertEqual(set(positions), {(0, round(0.4 * 1920 - 304))})


class CropFilterTest(unittest.TestCase):
    def test_writes_the_path_as_an_expression_of_the_frame_number(self):
        info = base(crossing(0, 10, 0.2, 0.8, wobble=0.01))
        [parsed] = clips.parse([clip(aspect="9:16")], info)
        positions, _ = clips.crop_path(parsed, info)
        crop = clips.crop_filter(parsed, positions)
        width, height, across, down = re.fullmatch(r"crop=w=(\d+):h=(\d+):x='([^']*)':y='([^']*)'", crop).groups()

        self.assertEqual((width, height, down), ("608", "1080", "0"))
        self.assertLess(across.count("gte("), len(positions) / 5)

        for frame, (x, _) in enumerate(positions):
            self.assertLessEqual(abs(evaluate(across, frame) - x), clips.PATH_TOLERANCE_PX + 0.5, f"frame {frame}")

    def test_keeps_the_whole_frame_of_a_clip_the_shape_of_the_video(self):
        [parsed] = clips.parse([clip(aspect="16:9")], base())

        self.assertEqual(clips.crop_filter(parsed, clips.crop_path(parsed, base())[0]), "crop=w=1920:h=1080:x='0':y='0'")


class CaptionsTest(unittest.TestCase):
    def test_retimes_the_cues_a_clip_holds_to_its_own_start(self):
        captions = (
            "1\n00:00:01,000 --> 00:00:02,500\nmost editors\n\n"
            "2\n00:00:02,600 --> 00:00:04,000\nare stuck\n\n"
            "3\n00:00:09,000 --> 00:00:10,000\nnew\n"
        )

        self.assertEqual(
            clips.retime_captions(captions, 2.0, 8.0),
            "1\n00:00:00,000 --> 00:00:00,500\nmost editors\n\n2\n00:00:00,600 --> 00:00:02,000\nare stuck\n",
        )

        self.assertEqual(clips.retime_captions(captions, 12.0, 14.0), "")

    def test_never_writes_a_thousand_milliseconds(self):
        self.assertEqual(timestamp(1.9996), "00:00:02,000")
        self.assertEqual(timestamp(3725.25), "01:02:05,250")


class PlaceShotsTest(unittest.TestCase):
    def setUp(self):
        self.plan = clips.parse([clip(aspect="9:16")], base())
        self.shots = [
            {"id": "title", "start": 0, "end": 4, "layer": "full", "width": 1920, "height": 1080},
            {"id": "hook", "start": 3, "end": 5, "layer": "overlay", "clip": "teaser", "width": 608, "height": 1080},
            {"id": "late", "start": 7, "end": 9, "layer": "overlay", "clip": "teaser", "width": 608, "height": 1080},
            {"id": "gone", "start": 3, "end": 5, "layer": "overlay", "clip": "outro", "width": 608, "height": 1080},
            {"id": "wide", "start": 3, "end": 5, "layer": "overlay", "clip": "teaser", "width": 1080, "height": 1080},
        ]

    def test_gives_each_clip_its_own_shots_and_the_video_the_rest(self):
        with redirect_stdout(StringIO()) as printed:
            master, placed = clips.place_shots(self.shots, self.plan, True)

        self.assertEqual([shot["id"] for shot in master], ["title"])
        self.assertEqual({name: [shot["id"] for shot in shots] for name, shots in placed.items()}, {"teaser": ["hook"]})
        self.assertIn("Left out, for not fitting their clip: late (outside teaser, 2.00-8.00s)", printed.getvalue())

    def test_refuses_a_clip_shot_its_clip_no_longer_holds(self):
        with self.assertRaisesRegex(Problem, r"gone \(clips.json has no clip outro\), wide \(made at 1080x1080, but teaser is 608x1080\)"):
            clips.place_shots(self.shots, self.plan, False)


class ShotFramingTest(unittest.TestCase):
    def test_puts_the_face_in_the_crop_s_own_pixels(self):
        info = base(crossing(0, 10, 0.5, 0.5))
        [parsed] = clips.parse([clip(aspect="9:16")], info)
        shot = {"id": "hook", "start": 3, "end": 4, "frames": 30, "clip": "teaser", "width": 608, "height": 1080}

        faces = clips.shot_faces(shot, parsed, info)

        self.assertEqual(faces[0], {"t": 0.0, "x": 112, "y": 324, "w": 384, "h": 216})
        self.assertEqual(len(faces), 5)
        self.assertEqual(clips.shot_crop(shot, parsed, info), "crop=w=608:h=1080:x='656':y='0'")


@unittest.skipUnless(HAS_FFMPEG, "needs ffmpeg")
class CutTest(unittest.TestCase):
    def setUp(self):
        self.folder = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.folder)

        for name, value in {"CLIPS_DIR": self.folder / "clips", "SHOTS": self.folder / "shots"}.items():
            patcher = mock.patch.object(clips, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)

    def footage(self, path, seconds):
        subprocess.run(
            [
                "ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", f"testsrc2=size=1280x720:rate={FPS}:duration={seconds}",
                "-f", "lavfi", "-i", f"sine=frequency=440:sample_rate=48000:duration={seconds}",
                "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", path,
            ],
            check=True,
        )

    def layer(self, shot, width, height, seconds):
        (self.folder / "shots" / shot).mkdir(parents=True)
        subprocess.run(
            [
                "ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", f"color=c=red@0.5:size={width}x{height}:rate={FPS}:duration={seconds}",
                "-vf", "format=yuva420p", "-c:v", "libvpx-vp9", "-auto-alt-ref", "0", self.folder / "shots" / shot / "render.webm",
            ],
            check=True,
        )

    def test_cuts_a_reframed_clip_from_the_video_with_its_own_shots_on_top(self):
        joined = self.folder / "joined.mp4"
        info = base(crossing(0, 4, 0.3, 0.7), width=1280, height=720, duration=4.0)
        [parsed] = clips.parse([clip(start=1, end=3, aspect="9:16")], info)
        shot = {"id": "hook", "start": 1.5, "end": 2.5, "layer": "overlay", "clip": "teaser", "width": 404, "height": 720}

        self.footage(joined, 4)
        self.layer("hook", 404, 720, 1)

        cut, tracked = clips.cut(parsed, joined, [shot], info, ["-preset", "ultrafast", "-crf", "30"])
        made = probe(cut)

        self.assertTrue(tracked)
        self.assertEqual((made["width"], made["height"]), (404, 720))
        self.assertAlmostEqual(made["duration"], 2.0, delta=0.05)


if __name__ == "__main__":
    unittest.main()
