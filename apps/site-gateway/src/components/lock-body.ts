/**
 * The one field every 423 body of the gateway carries so a till or a kitchen screen can tell a
 * plain expiry from a cancelled subscription: both have reasonCode ENTITLEMENT_EXPIRED.
 *
 *   plainExpiry: true   a plain term expiry (the licence ran out; renewing fixes it)
 *   plainExpiry: false  anything else under that code (a cancelled subscription, or an expiry the
 *                       lock did not mark as plain, which fails closed)
 *
 * It is present exactly when reasonCode is ENTITLEMENT_EXPIRED and left out for every other reason
 * (suspended, revoked, clock tamper, missing): the reasonCode already says what those are.
 */
export function plainExpiryField(state: { reasonCode?: string; plainExpiry?: boolean }): {
  plainExpiry?: boolean;
} {
  return state.reasonCode === 'ENTITLEMENT_EXPIRED'
    ? { plainExpiry: state.plainExpiry === true }
    : {};
}
