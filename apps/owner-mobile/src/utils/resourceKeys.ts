/**
 * Cache keys of the location-dependent screens. Every location input must be
 * part of the key, otherwise useResource serves the previous location's
 * snapshot while the new one loads. Tested in cacheLeak.test.ts.
 */
export const liveKey = (scope: string) => `owner:live:${scope}`;
export const topItemsKey = (locationIdsKey: string) => `owner:top-items:${locationIdsKey}`;
export const cashKey = (scope: string, locationIdsKey: string, from: string, to: string) =>
  `cash:${scope}:${locationIdsKey}:${from}:${to}`;
export const reportKey = (tab: string, locationId: string, from: string, to: string) =>
  `analytics:${tab}:${locationId}:${from}:${to}`;
export const reportAllKey = (locationIdsKey: string, from: string, to: string) =>
  `analytics:all:${locationIdsKey}:${from}:${to}`;
export const alertsKey = (status: string, severity: string, locationFilter: string) =>
  `notifications:${status}:${severity}:${locationFilter}`;
