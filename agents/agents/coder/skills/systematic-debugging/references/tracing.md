# Tracing a failure to its start

## Following a value back

1. Note the exact failure: which value was wrong, and in which file and line it was used.
2. Ask what handed that value over. Open the caller and see what it passed.
3. Repeat for the caller's caller until you reach the first place the value is wrong: where it is read, computed or defaulted.
4. Fix it there. Then decide whether the layers in between should reject such a value, so the same mistake can't travel that far again.

When reading the code doesn't show the path, log it. Print the value and a stack trace just before the failing operation, run the one failing test, and read the trace from the bottom up:

```ts
console.error("writing to", directory, new Error().stack);
```

```python
import traceback; traceback.print_stack(); print("writing to", directory)
```

Remove the logging before you commit.

## Finding the failing part

When a request crosses several parts, such as a client, an API, a queue and a worker, don't guess which one is at fault:

1. At each boundary, log what goes in and what comes out.
2. Run the failing case once.
3. Find the first boundary where the output is wrong while the input was right. The fault is inside that part.
4. Repeat inside it.

## Finding the test that leaves a mess

When a test passes alone and fails in the suite, another test changed something it relies on. Run the suite's files in halves until the smallest pair that fails together is left, then look at what the first one leaves behind: files, environment variables, rows, mocks or timers.
