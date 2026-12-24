// Backwards-compatible re-export: the flag module lives in core/ so that
// core/auth.js does not pull a chat module into its import graph.
// Existing imports (tests, chat modules) keep working through this shim.
export * from '../core/group-attachments-flag.js';
