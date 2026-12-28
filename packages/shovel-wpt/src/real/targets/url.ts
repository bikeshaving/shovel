/** Shovel's URL and URLSearchParams, in place of the runtime's. */

import {URL, URLSearchParams} from "../../../../url/src/index.js";
import {expose} from "../expose.js";

export async function install(): Promise<void> {
	expose("URL", URL);
	expose("URLSearchParams", URLSearchParams);
}
