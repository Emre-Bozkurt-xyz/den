/**
 * The lazily loaded call engine entry (docs/CALLS.md §6). Everything that
 * pulls in livekit-client is reachable only through this module or the
 * CallLayer component, both loaded on demand by CallProvider.
 */
export { callController, useCallSnapshot } from './controller';
