export class ChildResumeError extends Error {
  code = 'WEIR_CHILD_RESUME_REFUSED'
  constructor(childId, cause) {
    super(`delegate: cannot resume Weir child "${childId}" — ${String(cause?.message ?? cause)}. Re-delegate through the normal supervision or worktree flow; the previous session and any lane work are preserved.`, { cause })
  }
}
