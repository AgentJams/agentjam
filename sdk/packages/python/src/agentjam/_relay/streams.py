from dataclasses import dataclass, field


@dataclass(frozen=True, kw_only=True)
class StreamEvent:
    """One event of a server-sent event stream."""

    event: str
    data: str


@dataclass(kw_only=True)
class EventParser:
    """Gathers the lines of a server-sent event stream into its events, skipping comments."""

    event: str = "message"
    data: list[str] = field(default_factory=list)

    def read(self, line: str) -> StreamEvent | None:
        """Reads the next line of the stream, without its line ending.

        Args:
            line: The line to read.
        Returns:
            The event the line completed, if any.
        """
        if line == "":
            return self._dispatch()

        if line.startswith(":"):
            return None

        name, _, value = line.partition(":")
        value = value.removeprefix(" ")
        if name == "event":
            self.event = value
        elif name == "data":
            self.data.append(value)

        return None

    def _dispatch(self) -> StreamEvent | None:
        event = StreamEvent(event=self.event, data="\n".join(self.data))
        dispatched = bool(self.data)
        self.event = "message"
        self.data = []

        return event if dispatched else None
