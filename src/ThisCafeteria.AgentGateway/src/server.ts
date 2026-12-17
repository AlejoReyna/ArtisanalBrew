import { randomUUID } from "node:crypto";
import express from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { HTTPFacilitatorClient } from "@x402/core/server";
import { ExactEvmScheme } from "@x402/evm/exact/server";
import { CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { x402ResourceServer } from "@x402/mcp";
import { privateKeyToAccount } from "viem/accounts";
import { z } from "zod";
import {
  createAgenticPaymentHttpApp,
  createAgenticPaymentRedeemer,
  type AgenticRedemptionRequest,
  type AgenticRedemptionResult,
  type AgenticPaymentChain,
} from "./agenticPaymentRedemption.js";
import { createRemoteSignerAccount } from "./remoteSigner.js";
import {
  IdempotencyStore,
  PostgresIdempotencyStore,
  requestHash,
  type AtomicStore,
} from "./requestBinding.js";

const port = Number(process.env.PORT ?? 4022);
const internalBaseUrl = process.env.ASPNET_INTERNAL_URL ?? "http://127.0.0.1:8080";
const gatewaySecret = process.env.AGENT_GATEWAY_SERVICE_SECRET;
const payTo = process.env.X402_PAY_TO;
const usdc = process.env.X402_USDC_ADDRESS;
const facilitatorUrl = process.env.X402_FACILITATOR_URL ?? "http://127.0.0.1:4020";
const maxSessions = 32;
const sessionTtlMs = 15 * 60_000;
const rateWindowMs = 60_000;
const rateLimit = 60;
const sessions = new Map<string, { transport: SSEServerTransport; expiresAt: number }>();
const requests = new Map<string, { count: number; resetAt: number }>();
const isProduction = process.env.NODE_ENV === "production";
const databaseUrl = process.env.AGENT_GATEWAY_DATABASE_URL;
if (isProduction && !databaseUrl) {
  throw new Error("FATAL: production mode requires AGENT_GATEWAY_DATABASE_URL for durable settlement and redemption records");
}
const fulfilled: AtomicStore<{
  correlationId: string;
  result: unknown;
  settleResponse: unknown;
  replay?: boolean;
}> = databaseUrl
  ? await PostgresIdempotencyStore.create(databaseUrl, 24 * 60 * 60_000, "x402-fulfillments")
  : new IdempotencyStore(15 * 60_000, 10_000);

/** Monotonic counter of facilitator /settle calls. Exported for test observability. */
let settleCallCount = 0;
export { settleCallCount };

if (!gatewaySecret || !payTo || !usdc) {
  throw new Error("AGENT_GATEWAY_SERVICE_SECRET, X402_PAY_TO, and X402_USDC_ADDRESS are required");
}

const facilitator = new HTTPFacilitatorClient({ url: facilitatorUrl });
const resourceServer = new x402ResourceServer(facilitator);
resourceServer.register("eip155:84532", new ExactEvmScheme());
await resourceServer.initialize();

const allowRequest = (key: string) => {
  const now = Date.now();
  const current = requests.get(key);
  if (!current || current.resetAt <= now) { requests.set(key, { count: 1, resetAt: now + rateWindowMs }); return true; }
  if (current.count >= rateLimit) return false;
  current.count += 1;
  return true;
};

const callInternal = async (route: string, body: unknown, correlationId: string) => {
  const response = await fetch(`${internalBaseUrl}${route}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-agent-gateway-secret": gatewaySecret, "x-correlation-id": correlationId },
    body: JSON.stringify({ ...(body as Record<string, unknown>), correlationId }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`ASP.NET resource request failed with ${response.status}`);
  return response.json();
};

/**
 * True only when the facilitator reports a completed settlement: an object
 * with success === true, no error fields, and a non-empty transaction id.
 */
export const isSuccessfulSettlement = (settleResponse: unknown): boolean => {
  if (!settleResponse || typeof settleResponse !== "object") return false;
  const response = settleResponse as Record<string, unknown>;
  if ("error" in response || response.errorReason) return false;
  if (response.success !== true) return false;
  return typeof response.transaction === "string" && response.transaction.length > 0;
};

/**
 * Extract the x402 payment metadata from the MCP extra context.
 * Returns undefined if no payment is present.
 */
const extractPayment = (extra: any): any | undefined => {
  return extra?._meta?.["x402/payment"] ?? extra?.meta?.["x402/payment"];
};

const createMcpServer = async () => {
const mcpServer = new McpServer({ name: "ArtisanalBrew Agent Gateway", version: "0.1.0" });

mcpServer.tool("search_products", "Search the ArtisanalBrew catalog (free).", { query: z.string().max(120) }, async ({ query }) => ({
  content: [{ type: "text", text: JSON.stringify(await callInternal("/internal/agent/resources/search-products", { query }, randomUUID())) }],
}));

// Patch request handler to pass _meta to tool callbacks (workaround for SDK limitation)
const originalCallTool = (mcpServer.server as any)._requestHandlers.get(CallToolRequestSchema.shape.method.value);
if (originalCallTool) {
  mcpServer.server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const extendedExtra = { ...extra, _meta: request.params?._meta };
    return originalCallTool(request, extendedExtra);
  });
}

/**
 * Register a paid tool that checks idempotency BEFORE settling x402 payment.
 *
 * Flow:
 * 1. Check for x402 payment metadata — return 402 challenge if absent.
 * 2. Compute idempotency key from (route, args) hash.
 * 3. If the idempotency store has a cached result, return it WITHOUT settling again.
 * 4. Verify the payment with the facilitator.
 * 5. Settle the payment with the facilitator.
 * 6. Execute the backend call and cache the result.
 *
 * This prevents the double-settle bug where replaying a paid request with
 * the same nonce would charge the user twice while returning cached output.
 */
const paidTool = async (name: string, description: string, price: string, route: string, schema: z.ZodRawShape) => {
  const accepts = await resourceServer.buildPaymentRequirements({
    scheme: "exact", network: "eip155:84532", payTo, price: { asset: usdc, amount: price },
  });

  const createPaymentChallenge = async (args: unknown, extra: any, error: string) => {
    const paymentRequired = await resourceServer.createPaymentRequiredResponse(
      accepts,
      {
        url: `mcp://tool/${name}`,
        description,
        mimeType: "application/json",
      },
      error,
      undefined,
      { toolName: name, arguments: args, meta: extra?._meta },
    );

    // The MCP SDK converts thrown tool errors to plain text and drops error.data.
    // Returning PaymentRequired as structured content preserves the x402 challenge
    // so an x402-aware client can construct and retry with a payment automatically.
    return {
      structuredContent: paymentRequired,
      content: [{ type: "text" as const, text: JSON.stringify(paymentRequired) }],
      isError: true,
    };
  };

  mcpServer.tool(name, description, schema, async (args: any, extra: any) => {
    const paymentMeta = extractPayment(extra);

    // No payment attached — return 402 challenge
    if (!paymentMeta) {
      return createPaymentChallenge(args, extra, "Payment required to access this tool");
    }

    // Idempotency check BEFORE settlement — prevents double-charge
    const hash = requestHash("POST", route, args, paymentMeta.payload ?? paymentMeta);
    
    try {
      const cachedResponse = await fulfilled.executeAtomic(hash, async () => {
        // Verify payment with facilitator
        const verifyResponse = await facilitator.verify(paymentMeta.payload ?? paymentMeta, accepts[0]);
        if (!verifyResponse || typeof verifyResponse !== "object" || "error" in verifyResponse || (verifyResponse as any).isValid !== true) {
          const verifyError = new Error(`Payment verification failed: ${JSON.stringify(verifyResponse)}`) as any;
          verifyError.code = -32002;
          throw verifyError;
        }

        // Settle payment — only happens for new (non-replay) requests
        const settleResponse = await facilitator.settle(paymentMeta.payload ?? paymentMeta, accepts[0]);
        settleCallCount++;

        // Only a settlement the facilitator confirms as successful lets the
        // backend run. Anything else (success:false, an error field, an empty
        // or malformed body) is a failed payment, and throwing here keeps the
        // result out of the idempotency store.
        if (!isSuccessfulSettlement(settleResponse)) {
          const settleError = new Error(`Payment settlement failed: ${JSON.stringify(settleResponse ?? null)}`) as any;
          settleError.code = -32002;
          throw settleError;
        }

        // Execute backend call
        const correlationId = randomUUID();
        const result = await callInternal(route, { ...args, requestHash: hash }, correlationId);
        
        return { correlationId, result, settleResponse, replay: false };
      });

      const paymentReceipt = cachedResponse.settleResponse && typeof cachedResponse.settleResponse === "object"
        ? cachedResponse.settleResponse : { settled: true };

      return {
        _meta: { "x402/payment-response": paymentReceipt },
        content: [{ type: "text", text: JSON.stringify({ 
          correlationId: cachedResponse.correlationId, 
          requestHash: hash, 
          result: cachedResponse.result,
          replay: cachedResponse.replay
        }) }],
      };
    } catch (error) {
      throw error;
    }
  });
};

await paidTool("create_brew_plan", "Create a structured brew plan; 0.01 test USDC.", "10000", "/internal/agent/resources/brew-plan", { productId: z.string().max(64), quantity: z.number().int().positive().max(1000) });
await paidTool("get_provenance_report", "Get a provenance report; 0.02 test USDC.", "20000", "/internal/agent/resources/provenance", { productId: z.string().max(64) });
await paidTool("request_wholesale_quote", "Request a wholesale quote; 0.02 test USDC.", "20000", "/internal/agent/resources/wholesale-quote", { productId: z.string().max(64), quantity: z.number().int().positive().max(10000) });
return mcpServer;
};

const app = express();

const agenticChainsJson = process.env.AGENTIC_PAYMENT_CHAINS_JSON;
const agentPrivateKey = process.env.AGENT_SESSION_PRIVATE_KEY;
const agentDeploySalt = process.env.AGENT_SMART_ACCOUNT_SALT;
const agentRedemptionToken = process.env.AGENT_REDEMPTION_API_TOKEN;
const agentSignerUrl = process.env.AGENT_SIGNER_URL;
const agentSignerAddress = process.env.AGENT_SIGNER_ADDRESS;
const agentSignerToken = process.env.AGENT_SIGNER_TOKEN;
if (isProduction && agentPrivateKey) {
  throw new Error("FATAL: AGENT_SESSION_PRIVATE_KEY is forbidden in production; configure the remote KMS/HSM signer");
}
const agentConfigurationPresent = [
  agenticChainsJson,
  agentPrivateKey,
  agentDeploySalt,
  agentRedemptionToken,
  agentSignerUrl,
  agentSignerAddress,
  agentSignerToken,
].some(Boolean);
if (agentConfigurationPresent) {
  if (!agenticChainsJson || !agentDeploySalt || !agentRedemptionToken) {
    throw new Error(
      "AGENTIC_PAYMENT_CHAINS_JSON, AGENT_SMART_ACCOUNT_SALT, and AGENT_REDEMPTION_API_TOKEN must be configured together",
    );
  }
  const remoteSignerConfigured = agentSignerUrl && agentSignerAddress && agentSignerToken;
  if (!remoteSignerConfigured && !agentPrivateKey) {
    throw new Error("Configure either the remote agent signer or a non-production AGENT_SESSION_PRIVATE_KEY");
  }
  if (isProduction && !remoteSignerConfigured) {
    throw new Error("FATAL: production agent redemption requires AGENT_SIGNER_URL, AGENT_SIGNER_ADDRESS, and AGENT_SIGNER_TOKEN");
  }
  const chains = JSON.parse(agenticChainsJson) as AgenticPaymentChain[];
  const signer = remoteSignerConfigured
    ? createRemoteSignerAccount({
        address: agentSignerAddress,
        signerUrl: agentSignerUrl,
        bearerToken: agentSignerToken,
      })
    : privateKeyToAccount(agentPrivateKey as `0x${string}`);
  const redeemer = createAgenticPaymentRedeemer({
    chains,
    signer,
    deploySalt: agentDeploySalt as `0x${string}`,
  });
  if (isProduction) await redeemer.preflight();
  const receipts: AtomicStore<{
    requestHash: string;
    request: AgenticRedemptionRequest;
    result: AgenticRedemptionResult;
  }> = databaseUrl
    ? await PostgresIdempotencyStore.create(databaseUrl, 30 * 24 * 60 * 60_000, "agentic-redemptions")
    : new IdempotencyStore(24 * 60 * 60_000, 10_000);
  app.use(createAgenticPaymentHttpApp({
    redeemer,
    apiToken: agentRedemptionToken,
    receipts,
  }));
}

app.get("/health/live", (_req, res) => res.json({
  status: "ok",
  mode: isProduction ? "production" : "development",
  persistence: databaseUrl ? "postgresql" : "memory",
  keyCustody: agentSignerUrl ? "remote-signer" : agentPrivateKey ? "process-local-development-only" : "disabled",
}));
app.get("/health/ready", async (_req, res) => {
  try { await fetch(facilitatorUrl, { method: "HEAD", signal: AbortSignal.timeout(2_000) }); res.json({ status: "ready", network: "eip155:84532", facilitator: facilitatorUrl }); }
  catch { res.status(503).json({ status: "not_ready", facilitator: facilitatorUrl }); }
});
app.get("/.well-known/agent-card.json", (_req, res) => res.json({ name: "ArtisanalBrew Supplier", protocol: "MCP", x402Support: true, network: "eip155:84532", endpoint: "/sse" }));
app.get("/bazaar", (_req, res) => res.json({ version: "1", resources: [
  { name: "create_brew_plan", method: "POST", price: "10000", asset: usdc, network: "eip155:84532" },
  { name: "get_provenance_report", method: "POST", price: "20000", asset: usdc, network: "eip155:84532" },
  { name: "request_wholesale_quote", method: "POST", price: "20000", asset: usdc, network: "eip155:84532" }
] }));
app.get("/sse", async (req, res) => {
  const ip = req.ip ?? "unknown";
  if (!allowRequest(`sse:${ip}`)) { res.status(429).json({ error: "rate limit exceeded" }); return; }
  if (sessions.size >= maxSessions) { res.status(503).json({ error: "session capacity reached" }); return; }
  const transport = new SSEServerTransport("/messages", res);
  sessions.set(transport.sessionId, { transport, expiresAt: Date.now() + sessionTtlMs });
  transport.onclose = () => sessions.delete(transport.sessionId);
  const server = await createMcpServer();
  await server.connect(transport);
});
app.post("/messages", express.json({ limit: "64kb" }), async (req, res) => {
  const sessionId = typeof req.query.sessionId === "string" ? req.query.sessionId : "";
  const session = sessions.get(sessionId);
  if (!session || session.expiresAt <= Date.now()) { sessions.delete(sessionId); res.status(404).json({ error: "unknown MCP session" }); return; }
  await session.transport.handlePostMessage(req, res, req.body);
});
setInterval(() => { for (const [id, session] of sessions) if (session.expiresAt <= Date.now()) { void session.transport.close(); sessions.delete(id); } }, 60_000).unref();
export { app, fulfilled };
if (process.env.NODE_ENV !== "test") {
  app.listen(port, () => console.log(JSON.stringify({ event: "gateway_started", port, network: "eip155:84532" })));
}
