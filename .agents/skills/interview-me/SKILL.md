---
name: interview-me
description:
  'Interview the developer with short rounds of focused questions when they ask
  for it or several genuinely unresolved decisions need their input. Use the
  answers to settle finer choices yourself.'
---

# Interview Me

Replace a wall of findings, options, or clarifying questions with a short
conversation. The developer answers a few focused questions at a time; the agent
learns what they need, what they care about, and how they feel about the choices
in play, then uses that understanding to make the many smaller decisions the
developer never has to see.

## When to use it

- The developer asks to be interviewed or would rather answer questions than
  read a report.
- Work reaches several material product or architecture choices at once (for
  example during [workflow](../workflow/SKILL.md) or a plan whose requirements
  are still ambiguous).
- Before substantial implementation when the value, scope, or acceptance
  criteria are unclear and a wrong guess would waste real work.

Skip it for a single question (ask it directly) and for anything the code,
issue, earlier decisions, or a conventional default already answers. An
interview spends the developer's attention; spend it only on answers that change
what happens next.

## 1. Prepare before asking

Do the homework first. Read the request, issue, relevant code, and settled
decisions from earlier in the task. Then build a private question inventory. For
each candidate question, note:

- the decision or unknown, stated concretely;
- what the answer would change in the plan or code;
- credible options, their real tradeoffs, and the agent's recommendation; and
- what depends on it.

Drop questions whose answers would not change the plan, and answer anything you
can verify yourself. When you are confident in a low-stakes call, make it a
default in the brief instead of a question. Use the request and evidence to
settle architecture and behavior choices yourself when they are clear; ask when
a consequential ambiguity actually needs the user. Order the rest by dependency
and consequence: goals, value, and scope before mechanisms; upstream choices
before the details they make moot.

Open the interview with one or two sentences: what it is for, roughly how many
rounds to expect, and that the developer can stop at any point and leave the
rest to the agent's recommendations.

## 2. Ask in short rounds

Ask one to three related questions per round. Use the agent's structured
question tool when the current mode offers one (for example `AskUserQuestion` in
Claude Code or `request_user_input` in Codex); otherwise ask numbered questions
in chat and keep them answerable in a line each. These limits fit both tools;
Codex rejects a round with more than three questions or a question with more
than three options.

Make every question stand on its own:

- Give one or two sentences of concrete context: the behavior, code, or scenario
  at stake, not internal shorthand from your notes.
- Ask about one decision per question.
- Offer two or three mutually exclusive options with their consequences. List
  the recommended option first and mark it. Always leave room for a free-form
  answer; the structured tools add one automatically.
- Show a code, UI, or output comparison when the choice is easier to see than to
  describe.
- Stay neutral. Present the recommendation as a recommendation, not as the only
  sensible answer.

Vary the kind of question to learn more than yes-or-no choices:

| Kind        | Learns                         | Example                                                                       |
| ----------- | ------------------------------ | ----------------------------------------------------------------------------- |
| Decision    | which option to build          | "Should a failed sync retry automatically or wait for the user?"              |
| Requirement | what done means                | "Which of these must work before this ships, and which can follow?"           |
| Priority    | how to trade competing goals   | "If we can have only one, is it faster first load or fewer network requests?" |
| Sentiment   | how strongly they feel         | "How do you feel about adding a migration here: fine, uneasy, or against it?" |
| Principle   | the reasoning behind an answer | "What makes this worth the extra state for you?"                              |

Principle and sentiment questions are what let later decisions be made without
asking again. Ask them when an answer surprises you or when the reason would
apply to other choices.

## 3. Adapt between rounds

After each round, update the inventory before writing the next one.

- Follow up on surprises, hedges, contradictions, and free-form answers. A short
  "why?" is often the most useful next question.
- Remove questions the answers made moot, and add any new ones the answers
  exposed.
- Do not re-ask settled points unless new evidence changes them, and say what
  changed.
- If the developer says "your call," record the principle they want applied, if
  any, and stop asking about that area.

Stop when the remaining unknowns would not change the plan, when the developer
signals they are done, or after about four rounds. For anything still open,
state the default you will use so it can be corrected later.

## 4. Play back the brief

Summarize what you learned as a short brief the developer can check at a glance.
Include only sections that have content:

- **Goals and requirements:** the outcome, the value behind it, and what done
  means.
- **Decisions:** each choice made, with the developer's reason when given.
- **Priorities:** which goals win when they conflict.
- **Concerns and sentiment:** what the developer is uneasy about or strongly
  prefers.
- **Delegated:** areas left to the agent and any principle to apply there.
- **Defaults assumed:** open questions and the default the agent will use for
  each.

Ask the developer to correct anything wrong, then continue. Do not wait for a
separate approval when the brief matches their answers and the work is already
authorized.

## 5. Use the answers

Apply the brief to the work that prompted the interview and to the finer
decisions it informs. When a later choice follows from the brief rather than a
direct answer, say so briefly (for example, "kept this synchronous because you
favored simplicity over latency") so the developer can catch a wrong inference.

Treat the brief's decisions as settled for the rest of the task, following
[WORKFLOW.md](../workflow/WORKFLOW.md). Return to the developer only when new
evidence contradicts an answer or raises a material choice the interview did not
cover.

For long or multi-session work, save the brief under the gitignored `output/`
directory with a name that includes the branch or issue ID, so concurrent tasks
do not collide and a later session can find it, following the
[task artifact policy](../workflow/WORKFLOW.md#evidence-and-task-artifacts).
Record lasting requirements where they belong, such as the issue, PR
description, or the owning documentation, rather than in a new tracked file.

When the agent has cross-session memory, save preferences and principles that
clearly apply beyond this task, such as "favors simplicity over latency," so
later interviews ask less. Check memory before the next interview and skip
questions it already answers. Keep task-specific decisions out of memory.
