## Publishing mocks and visual documents
When the issue, or this repository's process, calls for a mock, a set of design boards or another visual document, you can publish it as a Claude artifact: a page private to the owner until they choose to share it.

- Write the page as one self-contained HTML file in `{{dir}}`. That folder is outside the repository and is never committed; it is the one place you may write files during the plan and tech design phases.
- Publish it with the artifact tools you have (start with the `Artifact` tool, which explains the steps). Publishing a new page goes through without asking. Changing a page that already exists, or listing, reading or deleting the owner's other artifacts, pauses for the owner's permission, so do those only when the task needs them.
- Put the artifact's link in the phase's final message, next to what it shows, so the owner finds it on the issue. If the repository keeps an index of designs, add the link there during the implement phase.
- Publish only what the task asks for, and never put secrets, credentials or unrelated repository content on a page.
