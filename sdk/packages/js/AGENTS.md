# AgentJam JS SDK

## Introduction

This is the AgentJam SDK for JavaScript/TypeScript

## Conventions

Utilize the following coding conventions:

1. Prefer arrow function syntax (i.e., `const x = () => {}`) for writing standalone methods. Methods inside a class should use the traditional `public x() {}` syntax.
2. Utilize JSDoc for all APIs that can be consumed by a user of the SDK. Avoid being overly verbose in JSDoc comments so they are easy for the user to understand. 2 sentences on average for the JSDoc description, a hard limit at 3 sentences if you really need more. Parameter and return value descriptions should also range from a couple words to one sentence max. Document function preconditions, postconditions, and side effects, if relevant. JSDoc for methods intended to be called by the user must document every parameter with `@param name description`, with no dash between the name and description, and the return value with `@returns`, followed by any `@throws {ErrorType}` tags. Separate the description from the tags with an empty ` *` line, and keep the `@param`, `@returns`, and `@throws` tags contiguous with no blank lines between them:

   ```ts
   /**
    * Sends a message to another agent and resolves with its reply.
    *
    * @param to The name of the recipient agent.
    * @param text The message to send.
    * @returns The recipient's reply.
    * @throws {TimeoutError} If no reply arrives within the timeout.
    */
   ```

3. Perform regression, unit, and integration testing for all key components of the SDK.
4. Make use of syntactic sugar wherever it can aid in improving readability. Common examples are spread syntax and inline arrow functions.
5. After applying code changes, run prettier on the changed files to make sure they are correctly formatted.
6. Write infinite loops as `while (true)`, never `for (;;)`.
7. In a `switch`, separate each case body from the next `case` with a blank line. Stacked labels that share a body stay together, so the blank line goes after the shared body rather than between the labels.
8. Imports follow VS Code's Organize Imports order, which prettier enforces through `prettier-plugin-organize-imports`, so running prettier fixes them.
