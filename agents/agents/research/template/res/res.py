"""res: the research workspace's command line, for what research needs beyond a shell and a text editor.

It finds and saves sources (search, fetch, pdf, read, browse, sources), ties claims to them (quote,
quotes, cite check, cite render), shows data (chart), makes the files a reader asked for (export),
reads pages the same way run after run (extract), and keeps the project for later (status, pack,
unpack). Run `res <command> --help` for a command's
options. Every source is saved under sources/ word for word, and a report cites a recorded quote
as [^q7], so every claim can be checked against what was read.
"""

import argparse

import browse
import chart
import cite
import export
import extract
import project
import search
import sources
import web
from common import PROJECT, REPORT, fail, main, project_path


def command(commands, name, summary, *arguments):
    parser = commands.add_parser(name, help=summary, description=summary)

    for flags, options in arguments:
        parser.add_argument(*flags, **options)

    return parser


def parse():
    """Declares every command and reads the one that was run."""

    parser = argparse.ArgumentParser(prog="res", description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(dest="command", required=True, metavar="command")

    command(
        commands, "search", "Search the web, and save each result's text as a source.",
        (["query"], {"help": "what to look for, in plain words"}),
        (["--num"], {"type": int, "default": search.DEFAULT_RESULTS, "help": f"how many results, up to {search.MAX_RESULTS}"}),
        (["--chars"], {"type": int, "default": search.DEFAULT_RESULT_CHARS, "help": "how much of each result's text to keep"}),
        (["--domain"], {"action": "append", "default": [], "help": "only this site, such as sec.gov; repeat for more"}),
        (["--exclude-domain"], {"action": "append", "default": [], "help": "never this site; repeat for more"}),
        (["--since"], {"help": "only what was published on or after this date, such as 2026-03-01"}),
        (["--until"], {"help": "only what was published on or before this date"}),
        (["--category"], {"choices": search.CATEGORIES, "help": "the kind of page to favour"}),
    )
    command(
        commands, "fetch", "Save a page or a PDF at an address as a source, as markdown.",
        (["url"], {}),
        (["--browser"], {"action": "store_true", "help": "load the page in a browser first, for one that builds itself with scripts"}),
    )
    command(
        commands, "pdf", "Save a PDF's text as a source, from an address or a file, a marker before each page.",
        (["target"], {"help": "an address or a file"}),
        (["--pages"], {"help": 'only these pages, such as "3" or "2-9"'}),
    )
    command(commands, "read", "Save a file in the workspace as a source: PDF, DOCX, PPTX, XLSX, CSV, HTML, markdown or text.", (["file"], {}))
    command(
        commands, "browse", "Run a Playwright script that defines run(page, res), to reach what a plain fetch can't.",
        (["script"], {"help": "a Python file"}),
        (["--timeout"], {"type": float, "default": browse.DEFAULT_ACTION_TIMEOUT_MS / 1000, "help": "seconds each step of the script may take"}),
    )
    command(
        commands, "extract", "Run a stored script that defines extract(read), and write the values it returns as JSON.",
        (["script"], {"help": "a Python file"}),
        (["--out"], {"default": "values.json", "help": "where to write the values; defaults to values.json"}),
    )
    command(commands, "sources", "List the saved sources.", (["--find"], {"help": "only those whose title, address or text holds this"}))
    command(
        commands, "quote", "Record a span of a saved source as a quote to cite. Fails unless the source holds the text.",
        (["source"], {"help": "a source's id, such as s3"}),
        (["text"], {"help": "the source's own words, copied exactly"}),
    )
    command(commands, "quotes", "List the recorded quotes.", (["--source"], {"help": "only those from this source"}))

    citing = command(commands, "cite", "Check or write out the citations of the report or another file.").add_subparsers(dest="action", required=True, metavar="action")

    command(
        citing, "check", "Fail unless every citation is a recorded quote its source still holds, and every address is a saved source.",
        (["file"], {"nargs": "?", "help": "defaults to report.md"}),
        (["--allow-none"], {"action": "store_true", "help": "pass a file that cites nothing, such as notes that found nothing"}),
        (["--since"], {"help": "fail a file whose every citation is of a quote recorded before this time, such as 2026-03-01T09:00:00Z"}),
    )
    command(
        citing, "render", "Write the file out with each citation as a footnote quoting its source, and the sources listed.",
        (["file"], {"nargs": "?", "help": "defaults to report.md"}),
        (["--out"], {"help": 'where to write it, or "-" to print it; defaults to out/report.md'}),
    )

    command(
        commands, "chart", "Draw a chart of columns of a CSV file, saved under charts/ and shown to you.",
        (["data"], {"help": "a CSV file with a header row"}),
        (["--x"], {"required": True, "help": "the column along the horizontal axis"}),
        (["--y"], {"required": True, "help": "the column to plot, or several separated by commas"}),
        (["--kind"], {"choices": chart.KINDS, "default": "line"}),
        (["--title"], {"help": "what the chart shows, as a finding"}),
        (["--xlabel"], {}),
        (["--ylabel"], {}),
        (["--note"], {"help": 'a line under the chart, such as "Source: Eurostat, 2026"'}),
        (["--name"], {"help": "the chart is charts/<name>.png; defaults to the data file's name"}),
    )
    command(
        commands, "export", "Export to out/: the report as PDF, DOCX, PPTX or one HTML page, tables as XLSX or a CSV dataset, or a dashboard.",
        (["--to"], {"required": True, "choices": export.FORMATS}),
        (
            ["files"],
            {
                "nargs": "*",
                "help": "the markdown to export (report.md, or slides.md for pptx), the CSV files of a workbook (data/*.csv), "
                "the one CSV file of a dataset, or a dashboard's spec (dashboard.json)",
            },
        ),
        (["--name"], {"help": "the file is out/<name>.<format>"}),
    )
    command(commands, "status", "Print where the research stands: ledger, sources, notes, report and exports.")
    command(commands, "pack", "Pack the project into out/research-project.zip, to pick the research up later.")
    command(commands, "unpack", "Lay a packed project out as this project.", (["pack"], {"help": "a file `res pack` made"}))

    return parser.parse_args()


def dispatch():
    options = parse()

    PROJECT.mkdir(parents=True, exist_ok=True)

    match options.command:
        case "search":
            search.search(options.query, options)
        case "fetch":
            web.fetch(options.url, options.browser)
        case "pdf":
            web.pdf(options.target, options.pages)
        case "read":
            web.read_file(options.file)
        case "browse":
            browse.browse(options.script, options.timeout * 1000)
        case "extract":
            extract.extract(options.script, options.out)
        case "sources":
            sources.list_sources(options.find)
        case "quote":
            cite.record_quote(options.source, options.text)
        case "quotes":
            cite.list_quotes(options.source)
        case "cite":
            path = project_path(options.file) if options.file else REPORT

            cite.check(path, options.allow_none, options.since) if options.action == "check" else cite.render(path, options.out)
        case "chart":
            chart.chart(options.data, options)
        case "export":
            export.export(options.to, options.files, options.name)
        case "status":
            project.status()
        case "pack":
            project.pack()
        case "unpack":
            project.unpack(project_path(options.pack))
        case _:
            fail(f"Unknown command: {options.command}")


if __name__ == "__main__":
    main(dispatch)
