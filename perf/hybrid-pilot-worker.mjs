// Optional entry point for ONE disposable pilot site. Never used by the
// production build. Keep the normal router, scheduled handler and mailbox.
import worker from "../src/worker.js";
import { measure } from "./lib/hybrid-pilot.mjs";
export { AgentMailbox } from "../src/worker.js";

export default {
  ...worker,
  fetch(request, env, ctx) {
    if (request.method !== "POST" || !/^\/api\/orders\/?$/.test(new URL(request.url).pathname))
      return worker.fetch(request, env, ctx);
    return measure(env, local => worker.fetch(request, local, ctx));
  },
};
