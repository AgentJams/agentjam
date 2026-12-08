# The hypothesis ledger

`evidence/hypotheses.json` is where an investigation records what it considered. Write it with the `write` tool, and rewrite it whenever a hypothesis changes status.

## Format

```json
{
  "hypotheses": [
    {
      "id": "h1",
      "statement": "The coupon TypeError began with release checkout@4.2.1, deployed at 05:18.",
      "status": "supported",
      "query": "obs correlate --logs --level error",
      "result": "The first error is at 05:18, 0 minutes after checkout@4.2.1, the only deploy in the two hours before."
    },
    {
      "id": "h2",
      "statement": "The errors come from a rise in traffic.",
      "status": "refuted",
      "query": "duckdb -c \"SELECT timestamp::TIMESTAMP >= TIMESTAMP '2026-11-18 05:18:00' AS after_onset, count(*) / count(DISTINCT time_bucket(INTERVAL 1 MINUTE, timestamp::TIMESTAMP)) AS lines_per_minute FROM read_json_auto('evidence/logs/checkout.jsonl') WHERE level <> 'error' GROUP BY ALL ORDER BY after_onset\"",
      "result": "Requests logged a minute are the same before and after the onset."
    },
    {
      "id": "h3",
      "statement": "The payment provider was timing out.",
      "status": "untested",
      "query": null,
      "result": "No logs of the payments service could be pulled."
    }
  ]
}
```

| Field | Meaning |
| --- | --- |
| `id` | A short name you choose. `finish` takes the id of the root cause |
| `statement` | One sentence that the evidence could contradict |
| `status` | `supported`, `refuted` or `untested` |
| `query` | The one command, run from the project directory, whose output shows the status. `null` only when untested |
| `result` | What the command printed, in a sentence, with the numbers |

The file holds between one and twelve hypotheses.

## What makes a query good

- One command. Join steps with a pipe, or put them in a script under `evidence/` and run the script.
- It runs from the project directory and reads only what is under `evidence/`.
- It exits with 0 and prints something. A query that prints nothing shows nothing.
- Its output makes the point without the reader running anything else: both sides of a comparison, with counts.
- It runs in under two minutes.

A refuting query is as much a query as a supporting one. For "errors existed before the release", the query that counts errors before the release and prints 0 is the evidence.

## What finish checks

`finish` refuses, and tells you what to fix, when:

1. The file is missing, isn't JSON, or doesn't fit the format.
2. A hypothesis is supported or refuted with a `null` query.
3. The root cause you name isn't an id in the file, or its hypothesis isn't supported.
4. A query fails or prints nothing when `finish` runs it again.

A hypothesis whose query doesn't run is handed in as untested, whatever the file calls it, and a root cause resting on it is dropped. So run every query once more, as written in the file, before you call `finish`.

When the evidence shows no cause, call `finish` with a null root cause. That is accepted, and it is the right answer when no hypothesis is supported.
