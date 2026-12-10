import type { HttpBindings } from "@hono/node-server";
import { createFactory } from "hono/factory";

/**
 * The Hono env of the web server. It runs on `@hono/node-server`, so `c.env`
 * holds the Node.js `incoming` request and `outgoing` response.
 */
export type AppEnv = { Bindings: HttpBindings };

/** Creates apps, middleware and handlers that share {@link AppEnv}. */
export const factory = createFactory<AppEnv>();
