import type { GatewayConfig } from "./config.js";
import { autoReviewModels } from "./auto-review.js";
import { autoReviewTarget } from "./model-routing.js";
import { hasPlanLogin } from "./auth/chatgpt.js";

/** The reviewer slugs this gateway advertises to a Codex login. */

/** The reviewer slugs this gateway can serve to a Codex login right now; any failure advertises nothing. */
export async function advertisedReviewers(config: GatewayConfig): Promise<string[]> {
  try {
    const served: string[] = [];
    for (const slug of autoReviewModels) {
      const target = autoReviewTarget(config, slug);
      // An alias spelled exactly like the slug takes the request, so it must really name the reviewer model; one that
      // points at another model would run the reviews on that model while the catalog claimed the native reviewer.
      const named = config.providers.find(provider => Object.hasOwn(provider.models, slug));
      if (named && named.models[slug] !== slug) continue;
      if (target?.type === "codex-subscription" && target.credentialFile && await hasPlanLogin(target.credentialFile)) served.push(slug);
    }
    return served;
  } catch { return []; }
}
