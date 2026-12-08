"""Runs a stored extractor, so pages that are checked over and over are read the same way each time.

The script is a Python file that defines `extract(read)` and returns what a monitor reports on, as
one JSON object. `read(url)` gives a page's main text as markdown, the way `res fetch` saves it,
`read(url, browser=True)` loads the page in a browser first, and `read.raw(url)` gives what the
address answered as it stands, for an API's JSON or a pattern in a page's HTML. Nothing is saved
as a source: an extractor reads what the pages show now.
"""

import importlib.util
import json
import math

from browse import script_error
from common import counted, fail, project_path, relative, write_json
from web import PDF_MAGIC, TEXT_TYPES, decoded, download, page_markdown, pdf_markdown, rendered_page, web_address

MAX_VALUES = 200
MAX_VALUES_BYTES = 200_000


class Reader:
    """What an extractor is handed to read pages with. An address is downloaded once per run."""

    def __init__(self):
        self.downloads = {}

    def downloaded(self, url):
        address = web_address(url)

        if address not in self.downloads:
            self.downloads[address] = download(address)

        return self.downloads[address]

    def raw(self, url):
        """Gives what an address answered as it stands: a page's HTML, or an API's JSON."""

        body, content_type, _ = self.downloaded(url)

        return decoded(body, content_type)

    def __call__(self, url, browser=False):
        """Gives a page's main text as markdown, or a PDF's text, loading the page in a browser first when asked."""

        if browser:
            html, landed = rendered_page(web_address(url))

            return page_markdown(html, landed)[1]

        body, content_type, landed = self.downloaded(url)

        if body.startswith(PDF_MAGIC) or "application/pdf" in content_type:
            return pdf_markdown(body, None)[1]

        text = decoded(body, content_type)

        return text if content_type.startswith(TEXT_TYPES) else page_markdown(text, landed)[1]


def load_script(path):
    """Loads an extractor and returns its `extract` function."""

    if not path.is_file():
        fail(f"There is no script at {path.name}. Write one that defines `extract(read)`")

    spec = importlib.util.spec_from_file_location("extract_script", path)
    module = importlib.util.module_from_spec(spec)

    try:
        spec.loader.exec_module(module)
    except Exception:
        fail(f"{path.name} couldn't be loaded:\n{script_error(path)}")

    if not callable(getattr(module, "extract", None)):
        fail(f"{path.name} must define `extract(read)`")

    return module.extract


def unusable(value, name):
    """Lists what in a value JSON can't carry, or a later run couldn't be compared against."""

    if isinstance(value, float) and not math.isfinite(value):
        return [f"{name} isn't a finite number"]

    if value is None or isinstance(value, (str, int, float, bool)):
        return []

    if isinstance(value, list):
        return [problem for index, item in enumerate(value) for problem in unusable(item, f"{name}[{index}]")]

    if isinstance(value, dict):
        named = [f"{name} has a key that isn't text" for key in value if not isinstance(key, str)]

        return [*named, *(problem for key, item in value.items() for problem in unusable(item, f"{name}.{key}"))]

    return [f"{name} is a {type(value).__name__}, which JSON can't carry. Return text, numbers, true or false, lists and objects"]


def checked(values, name):
    """Checks what an extractor returned is one JSON object of values, small enough to keep."""

    if not isinstance(values, dict) or not values:
        fail(f"{name} must return a JSON object with a value for each thing the report covers, and it returned {type(values).__name__}")

    problems = unusable(values, "The result")

    if problems:
        fail(f"{name} returned values that can't be kept:\n" + "\n".join(f"- {problem}" for problem in problems))

    missing = [key for key, value in values.items() if value is None or value == ""]

    if missing:
        fail(
            f"{name} returned nothing for {', '.join(missing)}. Raise an error when a page doesn't show what the script "
            "looks for, and return text that says so, such as \"not listed\", when the page shows there is none"
        )

    if len(values) > MAX_VALUES or len(json.dumps(values)) > MAX_VALUES_BYTES:
        fail(f"{name} returned too much to compare run by run. Return at most {MAX_VALUES} values, each as short as what the report needs")

    return values


def extract(script, out):
    """Runs an extractor and writes what it returns as JSON.

    Fails with the script's own line when it raises, and when what it returns isn't a JSON object
    with something for every value, so a failed run is the one sign that a script needs repair.
    """

    path = project_path(script)
    run = load_script(path)

    try:
        values = run(Reader())
    except Exception:
        fail(f"{path.name} failed:\n{script_error(path)}")

    output = project_path(out)

    write_json(output, checked(values, path.name))
    print(json.dumps(values, indent=1, ensure_ascii=False))
    print(f"Wrote {relative(output)}: {counted(len(values), 'value')}.")
