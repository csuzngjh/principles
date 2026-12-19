// Build inputs only. Production always shows both phases. An isolated Lab
// arm changes only these two defaults in its pinned source revision.
// Never read experiment flags, workspace content or environment variables here.
export const CORE_DISPLAY = Object.freeze({ early: true, late: true });
