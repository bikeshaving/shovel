/**
 * The Web Platform Tests for IndexedDB, run with the real testharness.js
 * against both backends, which must behave identically. See src/real/suite.ts.
 */

import {defineSuite} from "../src/real/suite.js";

defineSuite("IndexedDB", {
	"indexeddb:memory": "indexeddb.json",
	"indexeddb:sqlite": "indexeddb.json",
});
