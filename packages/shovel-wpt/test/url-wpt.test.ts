/**
 * The Web Platform Tests for URL, run with the real testharness.js. See
 * src/real/suite.ts.
 */

import {defineSuite} from "../src/real/suite.js";

defineSuite("URL", {"url:js": "url.json"});
