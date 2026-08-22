// Explicit app entry point.
//
// Expo's default entry ("expo/AppEntry.js") does `import App from '../../App'`,
// i.e. it expects App.(js|tsx) at the project root. This app keeps its root
// component at src/App.tsx, so Metro failed with
// "Unable to resolve module ../../App from .../expo/AppEntry.js".
// Declaring our own entry (see "main" in package.json) fixes that.
import { registerRootComponent } from 'expo';

import App from './src/App';

registerRootComponent(App);
