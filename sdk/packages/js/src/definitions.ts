import type {
  JsonObject,
  NoTriggers,
  RunMode,
  Skill,
  Trigger,
} from "./types.js";

/**
 * Returns a `defineSkill()` whose skills receive `Context`, the type of the `context` you pass to `connect()`, such
 * as `export const defineSkill = skillsWith<{ db: Database }>()`.
 *
 * @returns The `defineSkill()` for skills of an agent connected with that context.
 */
export const skillsWith =
  <Context extends object = object>() =>
  /**
   * Defines a skill, inferring its input type from its `input` schema so `perform` and `consider` see the parsed
   * input, each trigger's config and event types from its trigger, and the keys of `task.included` from its
   * `attachments`. Without a schema, a task's input is the requester's raw input.
   *
   * @param skill The skill, with its `consider` and `perform`.
   * @returns The same skill, typed.
   */
  <
    Input = JsonObject | undefined,
    Output = unknown,
    Triggers extends Record<string, Trigger> = NoTriggers,
    const RunsAs extends RunMode[] = RunMode[],
    Included extends string = string,
  >(
    skill: Skill<Input, Output, Context, Triggers, RunsAs, Included>,
  ) =>
    skill;

/** Defines a skill of an agent connected without a `context`, inferring its input type from its `input` schema. */
export const defineSkill = skillsWith();

/**
 * Defines a trigger, inferring its config type from its `config` schema so `onScheduleActive` and a skill's
 * `consider` see each schedule's parsed config, and its event type from its `event` schema so `fire()` and a
 * skill's `perform` see each event's data.
 *
 * @param trigger The trigger, with its `onScheduleActive`.
 * @returns The same trigger, typed.
 */
export const defineTrigger = <Config = JsonObject, Event = JsonObject>(
  trigger: Trigger<Config, Event>,
) => trigger;
