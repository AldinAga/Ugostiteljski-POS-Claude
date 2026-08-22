module.exports = function (api) {
  api.cache(true);
  return {
    presets: ['babel-preset-expo'],
    // NOTE: the 'react-native-reanimated/plugin' entry was removed — the
    // package is not a dependency of this app (nor anywhere in the workspace)
    // and nothing in src/ imports it, so Babel failed to resolve the plugin on
    // every Metro build. Re-add it (together with the dependency) if
    // react-native-reanimated is ever adopted here.
    plugins: [],
  };
};
