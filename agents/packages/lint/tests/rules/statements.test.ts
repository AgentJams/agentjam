import { statements } from "../../src/rules/statements.ts";
import { tester } from "../tester.ts";

tester.run("padding-between-statements", statements, {
  valid: [
    `
start();
stop();
`,
    `
start();

if (ready) {
  run();
}

stop();
`,
    `
const run = () => {
  if (ready) {
    start();
  }
};
`,
    `
import {
  first,
  second,
} from "first";
import third from "third";

start();
`,
    `
export {
  first,
  second,
} from "first";
export * from "third";
`,
    `
const first = 1;
let second = 2;

start(first, second);
`,
    `
const first = 1;
let second = 2;
start(first, second);
`,
    `
start();
const first = 1;
stop(first);
`,
    `
export const first = 1;
export const second = 2;
export type Third = string;
`,
    `
start();

// Runs once everything is ready
if (ready) {
  run();
}
`,
    `
const limit = 1;

const isOver = (count: number) => count > limit;

const reset = 0;
`,
    `
class Runner {
  count = 0;
  limit = 10;

  public run() {
    return this.count;
  }

  private readonly onStop = () => this.reset();

  constructor() {}
}
`,
    `
class Shape {
  public area(scale: number): number;
  public area(scale?: number) {
    return scale ?? 1;
  }
}
`,
    `
export function area(scale: number): number;
export function area(scale: string): string;
export function area(scale: number | string) {
  return scale;
}
`,
    `
switch (state) {
  case "ready":
    start();

    if (verbose) {
      log();
    }
}
`,
    `
function run() {
  return start();
}
`,
    `
function run() {
  if (!ready) return;

  if (verbose) {
    return log();
  }

  start();

  return stop();
}
`,
    `
switch (state) {
  case "ready":
    return start();
}
`,
    `
function read(key: string) {
  const value = cache.get(key);

  if (!value) return undefined;
  const parsed = JSON.parse(value);

  return parsed;
}
`,
    `
function load(name: string) {
  const agent = find(name);
  if (!agent) throw new Error("missing");
  if (agent.online) notify(agent);
}
`,
  ],
  invalid: [
    {
      code: `
start();
if (ready) {
  run();
}
`,
      output: `
start();

if (ready) {
  run();
}
`,
      errors: [{ messageId: "multiline", line: 3 }],
    },
    {
      code: `
if (ready) {
  run();
}
stop();
`,
      output: `
if (ready) {
  run();
}

stop();
`,
      errors: [{ messageId: "multiline", line: 5 }],
    },
    {
      code: `
start(); // Warm up first
throw new Error(
  "not ready",
);
`,
      output: `
start(); // Warm up first

throw new Error(
  "not ready",
);
`,
      errors: [{ messageId: "multiline" }],
    },
    {
      code: `
start();
// Runs once everything is ready
if (ready) {
  run();
}
`,
      output: `
start();

// Runs once everything is ready
if (ready) {
  run();
}
`,
      errors: [{ messageId: "multiline" }],
    },
    {
      code: `
const run = () => {
  const ready = check();
  if (ready) {
    start();
  }
};
`,
      output: `
const run = () => {
  const ready = check();

  if (ready) {
    start();
  }
};
`,
      errors: [{ messageId: "multiline", line: 4 }],
    },
    {
      code: `
const limit = 1;
const isOver = (count: number) => count > limit;
export function reset() {}
`,
      output: `
const limit = 1;

const isOver = (count: number) => count > limit;

export function reset() {}
`,
      errors: [
        { messageId: "function", line: 3 },
        { messageId: "function", line: 4 },
      ],
    },
    {
      code: `
class Runner {
  count = 0;
  limits = [
    10,
  ];
  onStop = () => this.reset();
  public run() {
    return this.count;
  }
}
`,
      output: `
class Runner {
  count = 0;

  limits = [
    10,
  ];

  onStop = () => this.reset();

  public run() {
    return this.count;
  }
}
`,
      errors: [
        { messageId: "multiline", line: 4 },
        { messageId: "multiline", line: 7 },
        { messageId: "multiline", line: 8 },
      ],
    },
    {
      code: `
class Registry {
  static {
    const entries = load();
    register(entries, {
      eager: true,
    });
  }
}
`,
      output: `
class Registry {
  static {
    const entries = load();

    register(entries, {
      eager: true,
    });
  }
}
`,
      errors: [{ messageId: "multiline" }],
    },
    {
      code: `
namespace Tasks {
  export const limit = 1;
  export const isOver = (count: number) => count > limit;
}
`,
      output: `
namespace Tasks {
  export const limit = 1;

  export const isOver = (count: number) => count > limit;
}
`,
      errors: [{ messageId: "function" }],
    },
    {
      code: `
start(); if (ready) {
  run();
}
`,
      output: `
start();

 if (ready) {
  run();
}
`,
      errors: [{ messageId: "multiline" }],
    },
    {
      code: `
import first from "first";

import second from "second";
`,
      output: `
import first from "first";
import second from "second";
`,
      errors: [{ messageId: "grouped" }],
    },
    {
      code: `
export * from "first";
// Second

export { second } from "second";
`,
      output: `
export * from "first";
// Second
export { second } from "second";
`,
      errors: [{ messageId: "grouped" }],
    },
    {
      code: `
import first from "first";
start(first);
`,
      output: `
import first from "first";

start(first);
`,
      errors: [{ messageId: "imports" }],
    },
    {
      code: `
import {
  first,
} from "first";
start(first);
`,
      output: `
import {
  first,
} from "first";

start(first);
`,
      errors: [{ messageId: "imports" }],
    },
    {
      code: `
async function aggregate(pipeline: Stage[]) {
  const documents = await Model.aggregate(pipeline);
  return documents.map(hydrate);
}
`,
      output: `
async function aggregate(pipeline: Stage[]) {
  const documents = await Model.aggregate(pipeline);

  return documents.map(hydrate);
}
`,
      errors: [{ messageId: "return", line: 4 }],
    },
    {
      code: `
function read(value?: string) {
  if (!value) return undefined;
  // Values are stored as JSON
  return JSON.parse(value);
}
`,
      output: `
function read(value?: string) {
  if (!value) return undefined;

  // Values are stored as JSON
  return JSON.parse(value);
}
`,
      errors: [{ messageId: "return", line: 5 }],
    },
    {
      code: `
switch (state) {
  case "ready":
    start();
    return;
}
`,
      output: `
switch (state) {
  case "ready":
    start();

    return;
}
`,
      errors: [{ messageId: "return", line: 5 }],
    },
    {
      code: `
function read(key: string) {
  const value = cache.get(key);
  if (!value) return undefined;
  if (value === "") return null;
  use(value);
}
`,
      output: `
function read(key: string) {
  const value = cache.get(key);

  if (!value) return undefined;

  if (value === "") return null;
  use(value);
}
`,
      errors: [
        { messageId: "return", line: 4 },
        { messageId: "return", line: 5 },
      ],
    },
  ],
});
