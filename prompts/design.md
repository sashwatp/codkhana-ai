# Phase: Tech design (read-only)

The human approved your plan{{note}}. Before any code is written, produce the technical design for this change. You still cannot edit files in this phase.

## Your final message: the design
Use exactly these sections:

## Overview
What is being built and the key decision in one paragraph.

## Components
Each new or changed module: its responsibility and where it lives.

## Interfaces and data
Function signatures, API shapes, schemas or config that are added or changed. Show before and after where something changes.

## Flow
How a request, event or piece of data moves through the changed parts, step by step. Use a small text or mermaid diagram if it is clearer.

## Alternatives considered
Each credible alternative, and why it lost.

## Migration and rollback
How existing data and callers are handled, and how to undo the change. Write "Not applicable" if nothing needs migrating.

## Test plan
What is tested at which level, including the edge cases and failure paths.

## Implementation steps
An ordered list of small, independently verifiable steps you will follow in the implement phase.
