---
name: orquesta
description: Work with Orquesta projects and their task, ownership, handoff, and recovery interfaces. Use for Orquesta development or an existing Orquesta-managed workflow.
---

# Orquesta

Help complete the user's current request. Use this skill for Orquesta-specific knowledge; choose the working method according to the task. Current user instructions take precedence over workflow advice here.

Ordinary research, discussion, and scoped code changes can proceed directly. Creating a task record, appointing specialists, or running project bootstrap is not a prerequisite for that work.

## Start From the Smallest Reliable Context

Read the current request and the files needed to understand the target. Expand reading when it helps answer a concrete question; a specialist may consult broader project context when needed.

When operating Orquesta's task or runtime state, identify the state root for that operation:

- An explicit `canonical_state_root` or CLI `--state-root` wins over `ORQUESTA_STATE_ROOT`, then the current directory. Resolve the actual path rather than inferring a sibling repository.
- A task-controller root has `.orquesta/CURRENT_ORCHESTRA.md` and `.orquesta/state/tasks.json`. Read the relevant task and its current ownership.
- A Desktop-managed project may instead use `.orquesta/state/project-bootstrap.json`. Obtain its exact root from the selected-project/runtime binding. A complete Foundation bootstrap does not require `CURRENT_ORCHESTRA.md`.

If the root or owner needed for a state mutation is unclear, clarify that operation before changing state. A missing management file is not a reason to block unrelated code work or create a new control plane.

## Use the Existing Project Interfaces

For an established managed workflow, continue through its current controller and records. In particular:

- Change task, agent, and session ownership through the applicable controller operation. Existing V3 placement uses PlacementIntent; it should not be replaced by separate manual edits to each registry.
- Keep accepted delivery, started work, produced results, and accepted completion distinct. Report what the runtime or result actually proves.
- Reuse the existing SessionBinding lifecycle for session replacement. Chat length is not a compaction counter.
- Preserve another owner's changes and the user's explicit permissions and review checkpoints.

Legacy V3/V4 procedures describe those environments. Use them when operating that environment or studying an existing contract, not as mandatory architecture for P3 or as instructions to recreate an old role hierarchy.

## References When Needed

- [Orchestration protocol](references/orchestration-protocol.md): existing managed delegation, ownership changes, acceptance, and session recovery.
- [Agent contract](references/agent-contract.md): an existing specialist appointment or completion-report contract.
- [Project bootstrap](references/project-bootstrap.md): actual setup or repair of the selected Desktop project.
- [State schema](references/state-schema.md): exact fields for the state being read or changed.
- [User support](references/user-support.md): existing durable question and approval records.

Read the reference that answers the current need. Scripts and other references remain available for specific operations; they are not a startup checklist.

## Complete the Requested Work

Within the agreed outcome, adapt the approach and continue through routine reversible steps. Ask when a missing decision changes the outcome or needs new authority, rather than asking again for work already requested.

Match verification to the change. Once relevant checks pass, broaden or repeat them only for a new change, failure, or concrete unresolved concern. Distinguish local checks from installed/live behavior when that distinction matters to the result.
