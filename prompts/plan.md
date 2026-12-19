# Phase: Plan (read-only)

Repository: `{{repo}}`
Issue #{{number}}: {{title}}
Opened by: @{{author}}
URL: {{url}}

<issue_body>
{{body}}
</issue_body>

<issue_comments>
{{comments}}
</issue_comments>

## What to do
1. Read the repository's process and conventions (see the session rules).
2. Investigate until you can explain how the relevant code works today. For a bug, find the root cause rather than the symptom and say how confident you are; for a feature, find the existing patterns it should follow.
3. Decide the smallest change that fully resolves the issue.

You cannot edit files or run commands that change anything in this phase.

## Your final message: the plan
Write it for a reviewer who will approve or redirect it in a couple of minutes. Use exactly these sections:

## Summary
Two or three sentences: what the issue asks for and what you will do about it.

## Findings
How the relevant code works today, with `path:line` references. For a bug: the root cause and the evidence for it.

## Approach
The change you will make and why this way. Mention any alternative you rejected in one line each.

## Changes
A list of files to add or modify, with what changes in each.

## Testing
Which tests you will add or change, and the exact commands you will run to verify (taken from the repo's own process).

## Risks and open questions
What could go wrong, what you are unsure of, and anything you are assuming. Write "None" if there are none.

Then end with one final line, exactly in this form:

`NEEDS_TECH_DESIGN: yes — <reason>` or `NEEDS_TECH_DESIGN: no — <reason>`

Answer **yes** when the change alters a data model or schema, a public interface or API, spans several modules with new structure, has more than one credible architecture, or needs a migration or rollout plan. Answer **no** for contained fixes and small features.
