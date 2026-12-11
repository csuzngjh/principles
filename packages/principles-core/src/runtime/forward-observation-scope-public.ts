/** Public forward authorization predicates and operator inspection contract. */
export {
  FORWARD_AUTHORIZATION_SCHEMA,
  FORWARD_REAL_SCOPE,
  FORWARD_SYNTHETIC_SCOPE,
  FORWARD_HOST_KINDS,
  forwardObservationScopeAuthorized,
  forwardObservationWorkspaceDigest,
  inspectForwardObservationAuthorization,
} from './forward-observation-scope.js';
export type { ForwardAuthorizationHostKind, ForwardObservationAuthorizationInspection } from './forward-observation-scope.js';
