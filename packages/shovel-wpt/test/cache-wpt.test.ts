/**
 * The Web Platform Tests for cache storage, run with the real testharness.js
 * against the memory cache. See src/real/suite.ts.
 */

import {defineSuite} from "../src/real/suite.js";

defineSuite("Cache Storage", {"cache:memory": "cache-memory.json"});
