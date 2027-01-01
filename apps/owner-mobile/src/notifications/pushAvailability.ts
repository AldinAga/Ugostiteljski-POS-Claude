/** Push settings are shown only where push can work: native platforms with the feature flag on. Web has no push. */
export function pushPrefsAvailable(platform: string, featureFlag: boolean): boolean {
  return featureFlag && platform !== 'web';
}
