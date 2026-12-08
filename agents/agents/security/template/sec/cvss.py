"""Scores a finding's severity from a CVSS v3.1 base vector, as the standard's own equations do."""

import math

PREFIX = "CVSS:3.1/"
WEIGHTS = {
    "AV": {"N": 0.85, "A": 0.62, "L": 0.55, "P": 0.2},
    "AC": {"L": 0.77, "H": 0.44},
    "UI": {"N": 0.85, "R": 0.62},
    "S": {"U": None, "C": None},
    "C": {"H": 0.56, "L": 0.22, "N": 0.0},
    "I": {"H": 0.56, "L": 0.22, "N": 0.0},
    "A": {"H": 0.56, "L": 0.22, "N": 0.0},
}
PRIVILEGES = {"N": (0.85, 0.85), "L": (0.62, 0.68), "H": (0.27, 0.5)}
METRICS = ("AV", "AC", "PR", "UI", "S", "C", "I", "A")
SEVERITIES = ("informational", "low", "medium", "high", "critical")
BANDS = ((9.0, "critical"), (7.0, "high"), (4.0, "medium"), (0.1, "low"))


def parse(vector):
    """A vector's metrics, refusing one that leaves a metric out or gives it a value the standard doesn't have."""

    if not vector.startswith(PREFIX):
        raise ValueError(f"A vector starts with {PREFIX}")

    metrics = dict(part.split(":", 1) for part in vector[len(PREFIX):].split("/") if ":" in part)

    if tuple(metrics) != METRICS:
        raise ValueError(f"A vector names {', '.join(METRICS)}, in that order")

    for name, value in metrics.items():
        if value not in (PRIVILEGES if name == "PR" else WEIGHTS[name]):
            raise ValueError(f"{name}:{value} isn't a CVSS v3.1 value")

    return metrics


def round_up(value):
    """Rounds up to one decimal the way the standard defines, which avoids floating-point surprises."""

    scaled = round(value * 100000)

    return scaled / 100000.0 if scaled % 10000 == 0 else (math.floor(scaled / 10000) + 1) / 10.0


def base_score(vector):
    metrics = parse(vector)
    changed = metrics["S"] == "C"
    loss = 1 - (1 - WEIGHTS["C"][metrics["C"]]) * (1 - WEIGHTS["I"][metrics["I"]]) * (1 - WEIGHTS["A"][metrics["A"]])
    impact = 7.52 * (loss - 0.029) - 3.25 * (loss - 0.02) ** 15 if changed else 6.42 * loss
    privileges = PRIVILEGES[metrics["PR"]][1 if changed else 0]
    exploitability = 8.22 * WEIGHTS["AV"][metrics["AV"]] * WEIGHTS["AC"][metrics["AC"]] * privileges * WEIGHTS["UI"][metrics["UI"]]

    if impact <= 0:
        return 0.0

    return round_up(min((1.08 if changed else 1) * (impact + exploitability), 10))


def severity(score):
    return next((name for floor, name in BANDS if score >= floor), "informational")
