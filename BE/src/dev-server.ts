import { serve } from "@hono/node-server";
import { app } from "./app";
import { isLocalProcessorUrl, normalizeApiCallbackOrigin, type Env } from "./env";

const port = Number(process.env.PORT ?? 8787);

const processorUrl = process.env.PROCESSOR_URL ?? "http://localhost:8080";
const callbackFromEnv = process.env.API_CALLBACK_ORIGIN;

/** Dev defaults: local Docker processor → host gateway; remote processor → no callbacks. */
let apiCallbackOrigin: string | undefined;
if (callbackFromEnv !== undefined) {
  apiCallbackOrigin = callbackFromEnv;
} else if (isLocalProcessorUrl(processorUrl)) {
  apiCallbackOrigin = "http://host.docker.internal:8787";
} else {
  apiCallbackOrigin = "";
}

const env: Env = {
  ASSETS: {
    fetch: async () => new Response("Not found", { status: 404 }),
  } as unknown as Fetcher,
  PROCESSOR_URL: processorUrl,
  API_CALLBACK_ORIGIN: apiCallbackOrigin,
  MONITOR_ORIGIN: process.env.MONITOR_ORIGIN ?? "https://rgb.sk",
  PAYPAL_MODE: process.env.PAYPAL_MODE,
  PAYPAL_CLIENT_ID: process.env.PAYPAL_CLIENT_ID,
  PAYPAL_CLIENT_SECRET: process.env.PAYPAL_CLIENT_SECRET,
  USER_PAYPAL: process.env.USER_PAYPAL,
  PASS_PAYPAL: process.env.PASS_PAYPAL,
  PAYPAL_CURRENCY: process.env.PAYPAL_CURRENCY,
  FREE_MODE: process.env.FREE_MODE,
};

const executionCtx = {
  waitUntil(promise: Promise<unknown>) {
    promise.catch((error) => {
      console.error("[globus-maker] background job failed:", error);
    });
  },
  passThroughOnException() {},
  props: {},
} as ExecutionContext;

console.log(`API listening on http://localhost:${port}`);
console.log(`Processor URL: ${env.PROCESSOR_URL}`);
if (apiCallbackOrigin === "") {
  console.log(
    "Processor callbacks: disabled (remote processor). Set API_CALLBACK_ORIGIN to a public tunnel URL for live progress/previews.",
  );
} else if (apiCallbackOrigin?.trim()) {
  console.log(`Processor callback origin: ${normalizeApiCallbackOrigin(apiCallbackOrigin)}`);
} else {
  console.log("Processor callback origin: (from each job request)");
}
console.log(
  `PayPal: ${env.PAYPAL_MODE ?? "sandbox"} / client ${
    env.PAYPAL_CLIENT_ID || env.USER_PAYPAL ? "configured" : "missing"
  }`,
);
console.log(`FREE_MODE: ${env.FREE_MODE?.trim() || "off"} (globe downloads ${env.FREE_MODE?.trim().toLowerCase() === "on" ? "skip checkout" : "require PayPal"})`);

serve({
  fetch: (request) => app.fetch(request, env, executionCtx),
  port,
  hostname: process.env.HOST ?? "0.0.0.0",
});
