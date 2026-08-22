// jest-dom matchers must be attached to the SAME `expect` instance the test
// files import. `import "@testing-library/jest-dom/vitest"` relies on that
// package resolving the identical vitest copy as the tests do — which breaks
// whenever pnpm hoists @testing-library/jest-dom next to a different vitest
// version than kds-web's own (kds-web is on vitest 2 while several sibling
// apps are on vitest 1, so both live in the store). The failure mode is a
// confusing "Invalid Chai property: toBeInTheDocument" even though the setup
// file ran. Importing the raw matchers and extending explicitly binds them to
// this app's vitest, which is resolution-order independent.
import * as matchers from "@testing-library/jest-dom/matchers";
import { expect } from "vitest";

expect.extend(matchers);
