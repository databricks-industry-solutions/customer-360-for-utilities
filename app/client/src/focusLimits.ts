// The most explicit ids (premise_number / account_number) one /api/focus/set
// definer takes (server/focusPlugin.ts), shared so the map's drawn-area guard
// can't drift from the server's check.
export const FOCUS_EXPLICIT_ID_CAP = 20_000;

// A saved focus group's size limits (server/appState.ts validates them), so
// the client never offers to save a group the server would reject.
export const FOCUS_GROUP_MAX_CELLS = 4000;
export const FOCUS_GROUP_MAX_VERTICES = 1000;

// The longest cohort SQL (characters, trimmed) the server signs, saves and
// runs (server/cohortSig.ts, appState.ts, focusPlugin.ts).
export const FOCUS_SQL_MAX = 20_000;

// A saved focus group's write-up (characters).
export const FOCUS_NOTES_MAX = 4000;
