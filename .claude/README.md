# Claude Code configuration

Project configuration Claude Code loads for this repository.
[AGENTS.md](../AGENTS.md) holds the working rules and takes precedence over any
skill.

- `skills/` links to `.agents/skills/`, which other coding agents share. Edit
  skills there.
- [WORKFLOW.md](../.agents/skills/workflow/WORKFLOW.md) describes the developer
  workflow: `/workflow` runs the fresh-context hill-climbing branch workflow;
  `/test-branch` and `/merge-ready` run focused verification and delivery
  stages; `/interview-me`, `/mental-model`, and `/post-merge-build` support them
  or run standalone; `/modern-web-guidance` supplies browser platform guidance.
- The shared [Modern Web Guidance skill](skills/modern-web-guidance/SKILL.md)
  supplies guidance for web platform changes and is used in Merge Ready's
  [browser platform review](../.agents/skills/workflow/WORKFLOW.md#review-browser-platform-changes).
