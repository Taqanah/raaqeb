---
status: accepted
---

# The export's version changes with the shape a release ships

The export's first line carries `version` (`exportVersion` in `src/shared/schemas/export.ts`). An import reads it before anything else. It reads its own version and the earlier versions `readableExportVersions` lists, converting each on the way in, and refuses any other, naming the reason. An unreleased version absorbs changes: `exportVersion` rises at most once per release, in the first pull request that makes the shape, in the header or in the history lines, differ from the last release's. Version 1 is the shape the first release shipped.

Released means published under a version tag, an alpha, a beta or a release candidate included: an operator can install one by its version and keep a file it wrote.

## Why

- The version is the only thing that lets an install tell an operator "this file is from another version of Raaqeb". A shape change that keeps the number passes that check and then fails on the first field that moved, which reads as a corrupt file ("invalid at line 1"), or worse, imports data into the wrong place.
- An export is how an operator moves between hosts or backends and how many keep backups, so it outlives the install that wrote it. An operator may import a file months after writing it, into a newer or an older Raaqeb.
- A number tells apart files that are in operators' hands. No operator holds a file of an unreleased shape, so the shapes between two releases need no number of their own, and a number for each would leave imports reading versions nobody ever wrote.

## Consequences

- A pull request that changes what a file holds looks at `exportVersion` in the last release's `src/shared/schemas/export.ts`. Where `main` still has that number, it raises it and keeps the released one readable; where `main` is already past it, it changes the unreleased version in place. A renamed type or a comment changes nothing.
- A file from a build between releases carries the unreleased number and may not import into the release.
- The release runbook checks it: when the export schema changed since the previous release and `exportVersion` did not, the release stops.
- An import reads the current version and the earlier ones `readableExportVersions` lists, rewriting each to the current shape on the way in, so a backup from an earlier release still imports. Any other version is refused, and dropping a version from the list needs its own decision.
