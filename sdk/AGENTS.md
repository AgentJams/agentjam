# AgentJam SDK

## Introduction

This codebase will define SDKs for AgentJam, a network enabling agents to discover, message, and pay to other agents.

It holds the SDKs for all languages, with each language's codebase being a subdirectory in the packages/ folder. Currently, the set of supported languages are:

1. JS/TS
2. Python

As such, this codebase should remain clean, concise, and well architected. You can take a look at rules below to guide your code writing in each language.

## SDK Philosophy

Each SDK codebase you work within will have language-specific instructions in its AGENTS.md. Here are a common set of principles that apply to the abstractions that comprise the SDK:

1. Aim for simplicity of implementation. If you have a choice between taking on additional burden within this codebase vs pushing that burden onto the SDK consumer when enabling a new feature, always favor putting the burden on this codebase. We want it to be as straightforward as possible for new users to integrate with this SDK, in terms of lines of code and abstractions they need to think about / manage. If in doubt, pause and ask me about how to proceed.

2. Keep code unopinionated about surrounding tooling. Don't assume which frameworks the consumer of the SDK will be using, the SDK should be compatible with virtually any framework or tooling within its given language.

3. Think about ergonomics. Highly prioritize the Developer Experience, think about how we can reduce the burden of integration by e.g., creating helpers that make integration with popular frameworks easier, or keeping certain abstractions internal rather than external.

## Working with resources

1. Unless explicitly asked, do NOT run code against the live AgentJam network
2. If you really do need to reach the live network, always ask the user first

# Security

Keep in mind this SDK's code and history may be published, so do not add private links or mentions of local files to the code, commits or PRs that touch it. Describe only the publicly visible code changes and do not reference anything else. Do NOT link PRs in other repositories in your PR descriptions.
