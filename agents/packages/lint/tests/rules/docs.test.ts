import { docs } from "../../src/rules/docs.ts";
import { tester } from "../tester.ts";

tester.run("complete-function-docs", docs, {
  valid: [
    `
const start = (task: Task) => run(task);
`,
    `
class GmailAdapter implements MailAdapter {
  /** {@inheritDoc MailAdapter.changeMessages} */
  public async changeMessages(messages: Message[], change: Change) {
    return this.apply(messages, change);
  }
}
`,
    `
/**
 * Counts the open tasks of an agent.
 *
 * @param agent The agent whose tasks to count.
 * @param since The start of the window.
 * @returns The number of open tasks.
 */
export const countTasks = async (agent: string, since: Date) => {
  const tasks = await TaskCommands.list(agent, since);

  return tasks.length;
};
`,
    `
/**
 * Closes a task and notifies its requester.
 *
 * @param task The task to close.
 */
export async function closeTask(task: Task) {
  await TaskCommands.close(task);
}
`,
    `
/**
 * Claims the expired leases so their work moves to a live session.
 *
 * WARNING: Claiming runs outside a transaction, so a lease may be claimed twice
 * when two sessions race.
 *
 * INVARIANT: A claimed lease always belongs to a live session.
 *
 * @param limit The most leases to claim.
 * @returns The claimed leases.
 */
const claimLeases = (limit: number) => LeaseCommands.claim(limit);
`,
    `
/**
 * Settles a task's payment.
 *
 * INVARIANT: A task settles at most once.
 *
 * Precondition: the task completed.
 *
 * Postcondition: the requester was charged and the task is marked settled.
 *
 * @param task The task to settle.
 * @return The receipt.
 * @throws If the requester's card is declined.
 */
const settleTask = (task: Task) => PaymentCommands.settle(task);
`,
    `
/**
 * Renders a task's summary.
 *
 * WARNING: Summaries skip archived fields.
 *
 * @param root0 The task to render.
 * @returns The summary.
 */
const renderSummary = ({ id, name }: Task) => \`\${id}: \${name}\`;
`,
    `
class TaskService {
  /**
   * Creates a service bound to a store.
   *
   * @param store The store tasks live in.
   */
  constructor(private readonly store: Store) {}

  /**
   * Lists the tasks of an agent.
   *
   * @param agent The agent whose tasks to list.
   * @returns The agent's tasks.
   */
  @Get()
  public listTasks(agent: string) {
    return this.store.list(agent);
  }

  /**
   * Stores a task.
   *
   * @param task The task to store.
   */
  public storeTask(this: TaskService, task: Task): Promise<void> {
    return this.store.save(task);
  }
}
`,
    `
/**
 * Stops the worker loop.
 */
const stopWorker = (): void => controller.abort();
`,
    `
/**
 * Asserts a task is open.
 *
 * @param task The task to check.
 */
function assertOpen(task: Task): asserts task is OpenTask {
  if (!task.open) throw new Error("closed");
}
`,
    `
// Retries the first run after a second
setTimeout(() => run(), 1000);
`,
    `
const run = () => {
  // WARNING: The queue may be empty during a deploy
  const next = queue.shift();

  return next;
};
`,
    `
const limit = 10; // The most tasks per page
const listTasks = () => TaskCommands.list(limit);
`,
    `
// oxlint-disable-next-line no-console
const logTask = (task: Task) => console.log(task);
`,
    `
/**
 * Counts the open tasks of an agent.
 *
 * @arg agent The agent whose tasks to count.
 * @return The number of open tasks.
 */
const countTasks = (agent: string) => TaskCommands.count(agent);
`,
    `
/**
 * Finds a task by its id.
 *
 * @param id The task's id.
 * @returns The task.
 */
function findTask(id: string): Task;
function findTask(id: string) {
  return TaskCommands.find(id);
}
`,
    `
/**
 * Merges the given task fields.
 *
 * @param fields The fields to merge.
 * @param fields.name The task's name.
 * @returns The merged task.
 */
const mergeTask = (fields: Fields) => ({ ...defaults, ...fields });
`,
  ],
  invalid: [
    {
      code: `
// Starts the task
const start = (task: Task) => run(task);
`,
      errors: [{ messageId: "comment", line: 2 }],
    },
    {
      code: `
// WARNING: Starting twice duplicates the task
export function start(task: Task) {
  run(task);
}
`,
      errors: [{ messageId: "comment", line: 2 }],
    },
    {
      code: `
/* Starts the task */
const start = () => run();
`,
      errors: [{ messageId: "comment" }],
    },
    {
      code: `
/** Stops the worker loop. */
const stopWorker = (): void => controller.abort();
`,
      errors: [{ messageId: "multiline" }],
    },
    {
      code: `
/**
 * Starts the task.
 */
const start = (task: Task) => run(task);
`,
      errors: [{ messageId: "parameters" }, { messageId: "returns" }],
    },
    {
      code: `
/**
 * Starts the task.
 *
 * @param task
 * @returns The run.
 */
const start = (task: Task) => run(task);
`,
      errors: [{ messageId: "parameters" }],
    },
    {
      code: `
/**
 * Starts the task.
 *
 * @param job The task to start.
 * @returns The run.
 */
const start = (task: Task) => run(task);
`,
      errors: [{ messageId: "parameters" }],
    },
    {
      code: `
/**
 * Lists the open tasks.
 *
 * @returns
 */
function listTasks() {
  return tasks.filter(isOpen);
}
`,
      errors: [{ messageId: "returns" }],
    },
    {
      code: `
/**
 * @param task The task to start.
 */
const start = (task: Task): void => run(task);
`,
      errors: [{ messageId: "description" }],
    },
    {
      code: `
/**
 * Starts the task.
 * @param task The task to start.
 */
const start = (task: Task): void => run(task);
`,
      errors: [{ messageId: "order" }],
    },
    {
      code: `
/**
 * Starts the task.
 * WARNING: Starting twice duplicates the task.
 *
 * @param task The task to start.
 */
const start = (task: Task): void => run(task);
`,
      errors: [{ messageId: "order" }],
    },
    {
      code: `
/**
 * Starts the task.
 *
 * INVARIANT: The task is open.
 *
 * WARNING: Starting twice duplicates the task.
 *
 * @param task The task to start.
 */
const start = (task: Task): void => run(task);
`,
      errors: [{ messageId: "order" }],
    },
    {
      code: `
/**
 * Starts the task.
 *
 * WARNING: Starting twice duplicates the task.
 * INVARIANT: The task is open.
 *
 * @param task The task to start.
 */
const start = (task: Task): void => run(task);
`,
      errors: [{ messageId: "order" }],
    },
    {
      code: `
/**
 * Starts the task.
 *
 * Postcondition: the task is running.
 *
 * Precondition: the task is open.
 *
 * @param task The task to start.
 */
const start = (task: Task): void => run(task);
`,
      errors: [{ messageId: "order" }],
    },
    {
      code: `
/**
 * Starts the task.
 *
 * Precondition: the task is open.
 *
 * INVARIANT: A task starts at most once.
 *
 * @param task The task to start.
 */
const start = (task: Task): void => run(task);
`,
      errors: [{ messageId: "order" }],
    },
    {
      code: `
/**
 * Starts the task.
 *
 * @param task The task to start.
 */
// WARNING: Starting twice duplicates the task
const start = (task: Task): void => run(task);
`,
      errors: [{ messageId: "comment", line: 7 }],
    },
    {
      code: `
/**
 * Starts the task.
 */
/**
 * Runs the task.
 */
const start = (): void => run();
`,
      errors: [{ messageId: "single", line: 5 }],
    },
    {
      code: `
class TaskService {
  // Lists the tasks of an agent
  public listTasks(agent: string) {
    return this.store.list(agent);
  }

  // WARNING: Bypasses the cache
  private readonly loadTask = (id: string) => this.store.load(id);
}
`,
      errors: [
        { messageId: "comment", line: 3 },
        { messageId: "comment", line: 8 },
      ],
    },
    {
      code: `
const handlers = {
  // Starts the task
  start(task: Task) {
    run(task);
  },
};
`,
      errors: [{ messageId: "comment", line: 3 }],
    },
    {
      code: `
interface Store {
  // Loads a task
  load(id: string): Promise<Task>;
}
`,
      errors: [{ messageId: "comment", line: 3 }],
    },
    {
      code: `
/**
 * Yields the open tasks.
 */
function* listTasks() {
  yield* tasks;
}
`,
      errors: [{ messageId: "returns" }],
    },
    {
      code: `
// Finds a task by its id
export function findTask(id: string): Task;
export function findTask(id: string) {
  return TaskCommands.find(id);
}
`,
      errors: [{ messageId: "comment", line: 2 }],
    },
    {
      code: `
// Renders the page
export default () => render();
`,
      errors: [{ messageId: "comment", line: 2 }],
    },
  ],
});
