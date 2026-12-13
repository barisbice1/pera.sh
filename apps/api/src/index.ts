/**
 * API entry point. Order matters (plan 5.5, 5.6): env → context (DB migrated) → services → jobs.startup()
 * (grant expiry, approval reconciliation) before the server accepts requests → listen → jobs.start().
 * Placeholder until implemented.
 */
export {};
