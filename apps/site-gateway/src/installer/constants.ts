/**
 * Fixed names the installer, the configure step and the uninstaller must agree on. One constant
 * each: a second spelling of the service or rule name is how the old scripts ended up removing a
 * service that was never the one installed.
 */

export const SERVICE_NAME = 'UgostiteljskiPOS-Gateway';

export const FIREWALL_RULE_NAME = 'UgostiteljskiPOS Gateway (TCP 13100)';

/** The installed gateway listens here (the code default 3100 is for development). */
export const GATEWAY_PORT = 13100;

/** NT AUTHORITY\LocalService, by SID so a localized Windows cannot break the lookup. */
export const LOCAL_SERVICE_SID = 'S-1-5-19';
