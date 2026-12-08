# Why tests flake

Each cause below comes with what it looks like, how to confirm it and what fixes it.

## Waiting on the clock

- **Looks like:** a fixed sleep followed by an assertion, which fails on a slow or busy machine.
- **Confirm:** shorten the sleep, or run under load, and it fails every time.
- **Fix:** wait for the condition itself with a deadline, by polling for the state, awaiting the event, or using the test framework's own wait helper.

## Real time and dates

- **Looks like:** failures near midnight, at a month's end, across a daylight saving change or on a machine in another time zone.
- **Confirm:** run with another `TZ`, and with a faked clock set to the boundary.
- **Fix:** fake or inject the clock, and state the time zone in the test.

## State shared between tests

- **Looks like:** passes alone and fails in the suite, or the other way round, and changes with the order. The state is a module-level variable, a singleton, a cache, an environment variable, the working directory, a file at a fixed path or rows left in a database.
- **Confirm:** run the suspected pair of tests in both orders.
- **Fix:** give each test its own state, and clean up in the teardown that runs even when the test fails.

## The order of unordered things

- **Looks like:** an assertion on the order of a set, a map, a directory listing, a query without an ordering, or results that arrive concurrently.
- **Confirm:** read the assertion and what produces the value.
- **Fix:** sort, or compare as sets, in the test. Order the result in the code only when callers rely on the order.

## Races in the code under test

- **Looks like:** work that isn't awaited, a callback that fires after the test ended, or two writers to one value. The error often shows up in a later test.
- **Confirm:** add a delay to one side and the failure becomes certain.
- **Fix:** fix the code, since this one is a real bug, and keep the test.

## Randomness

- **Looks like:** generated data that sometimes hits an edge, such as an empty string, a duplicate or a zero.
- **Confirm:** log the seed, and rerun with the seed of a failing run.
- **Fix:** fix the code when the edge is legal input. Otherwise constrain the generator, and add the edge as a test of its own.

## Ports, files and other machine-wide things

- **Looks like:** a fixed port that is already taken, a temporary file with a fixed name, or two test processes sharing one database. It fails when tests run in parallel.
- **Confirm:** run two copies of the suite at once.
- **Fix:** ask for port 0, use a unique temporary directory, and give each worker its own database or schema.

## The network

- **Looks like:** a test that calls a real service, and fails when the service is slow, down or rate limited.
- **Confirm:** run it with the network off.
- **Fix:** fake the service at the edge of the system. A test that needs the real service belongs in a suite CI runs apart from this one.

## Fewer resources in CI

- **Looks like:** fails only in CI, where there are fewer cores, less memory and slower disks than where its timeouts were tuned.
- **Confirm:** limit the cores locally, such as with `taskset -c 0`.
- **Fix:** fix the wait, as under "Waiting on the clock", rather than the limit.

## Leaked handles

- **Looks like:** a server, timer, connection or file watcher left open, which keeps running into the next test or keeps the process alive.
- **Confirm:** run the test alone with the framework's open-handle detection, where it has one.
- **Fix:** close them in teardown.
