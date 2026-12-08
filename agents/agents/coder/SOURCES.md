# Skill sources

The skills in `skills/` are written for pi in this repository's own words. Those listed below drew on public skill repositories: each was cloned at the commit shown, read as reference text, and distilled, and no passage or code was copied from any of them. Nothing from a source repository runs in the agent or in its sandbox.

| Repository | Licence | Commit read | What was read | Skills that drew on it |
| --- | --- | --- | --- | --- |
| [obra/superpowers](https://github.com/obra/superpowers) | MIT (`LICENSE`) | `22f0b46` | The test-driven-development, systematic-debugging, verification-before-completion and writing-plans skills, with their notes on good tests and root-cause tracing | `test-driven-development`, `systematic-debugging`, `plan-the-change`, and the Claims section of `verify-changes` |
| [mattpocock/skills](https://github.com/mattpocock/skills) | MIT (`LICENSE`) | `6f7f783` | The grilling, to-spec and to-questionnaire skills | `spec-from-request` |
| [Fission-AI/OpenSpec](https://github.com/Fission-AI/OpenSpec) | MIT (`LICENSE`) | `f1cd852` | The propose skill, and the docs on concepts and writing specs | `spec-from-request` |
| [multica-ai/andrej-karpathy-skills](https://github.com/multica-ai/andrej-karpathy-skills) | MIT, stated in its README and its skill's header. It has no licence file. | `2c60614` | The karpathy-guidelines skill | The Approach section of the pull request system prompt in `src/pi/services.ts`. No skill file. |
| [addyosmani/agent-skills](https://github.com/addyosmani/agent-skills) | MIT (`LICENSE`) | `e997ac5` | The deprecation-and-migration, api-and-interface-design and performance-optimization skills | `database-migrations`, `api-design`, `performance` |
| [anthropics/skills](https://github.com/anthropics/skills) | Apache-2.0 (`LICENSE.txt` in each of the two skills read). The repository has no licence at its root, and other skills in it carry other terms. | `e4bb5d9` | The webapp-testing and frontend-design skills | `ui-changes` |
| [vercel-labs/agent-skills](https://github.com/vercel-labs/agent-skills) | MIT, stated in its README. It has no licence file. | `5a37a63` | The web-design-guidelines skill and its rules, and the outline of react-best-practices | `ui-changes` and its `references/checklist.md` |
| [cloudflare/security-audit-skill](https://github.com/cloudflare/security-audit-skill) | MIT (`LICENSE`) | `c1c8a8c` | The security-audit skill's `SKILL.md`, `ATTACK-CLASSES.md` and `HUNTING.md` | `security-review` and its `references/attack-classes.md` |
| [hardikpandya/stop-slop](https://github.com/hardikpandya/stop-slop) | MIT (`LICENSE`) | `8da1f03` | `SKILL.md`, and the headings of its phrase and structure references | The Prose section of `remove-ai-slop` and its `references/prose.md`, and the plain-prose rule of `write-pull-request-description` |

Every repository listed was found and fetched.

The seven skills the agent had before, `stacked-pull-requests`, `resolve-merge-conflicts`, `fix-ci-failures`, `review-before-committing`, `write-pull-request-description`, `remove-ai-slop` and `verify-changes`, were adapted from the skills Cursor's cloud agents use, and moved here from Strompt builders without a change to their guidance beyond the additions named above.

`explore-a-codebase`, `upgrade-dependencies`, `repair-flaky-tests` and `cover-untested-code` were written for this agent and draw on no repository. The notes on plan-only tasks in `plan-the-change` and `spec-from-request` are this agent's own too.
