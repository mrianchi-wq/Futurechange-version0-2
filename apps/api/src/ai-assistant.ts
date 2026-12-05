import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { loadSession } from "./auth.js";

type ChatMessage = { role: "user" | "assistant"; content: string };
const MAX_HISTORY = 12;
const MAX_MESSAGE_CHARS = 4000;

function providerConfig() {
  const apiKey = process.env.OPENAI_API_KEY?.trim();
  const model = process.env.OPENAI_MODEL?.trim() || "gpt-4o-mini";
  return apiKey ? { apiKey, model } : null;
}

export async function registerAiAssistantRoutes(app: FastifyInstance, pool: Pool): Promise<void> {
  app.get("/ai-assistant/status", async (_request, reply) => {
    return reply.send({
      available: Boolean(providerConfig()),
      provider: "OpenAI",
      model: providerConfig()?.model ?? null,
      requiresServerConfiguration: !providerConfig()
    });
  });

  app.post<{ Body: { message: string; history?: ChatMessage[]; currentView?: string } }>(
    "/ai-assistant/chat",
    {
      config: { rateLimit: { max: 20, timeWindow: "1 minute" } },
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["message"],
          properties: {
            message: { type: "string", minLength: 1, maxLength: MAX_MESSAGE_CHARS },
            currentView: { type: "string", maxLength: 80 },
            history: {
              type: "array",
              maxItems: MAX_HISTORY,
              items: {
                type: "object",
                additionalProperties: false,
                required: ["role", "content"],
                properties: {
                  role: { type: "string", enum: ["user", "assistant"] },
                  content: { type: "string", minLength: 1, maxLength: MAX_MESSAGE_CHARS }
                }
              }
            }
          }
        }
      }
    },
    async (request, reply) => {
      const user = await loadSession(pool, request);
      if (!user) return reply.code(401).send({ error: "Authentication required." });

      const config = providerConfig();
      if (!config) {
        return reply.code(503).send({
          error: "The AI model provider is not configured. Add OPENAI_API_KEY to the private API environment; never put it in browser code."
        });
      }

      const history = (request.body.history ?? []).slice(-MAX_HISTORY);
      const messages = [
        {
          role: "system",
          content: [
            "You are FutureChange AI, a helpful career, recruitment, resume, interview, and platform assistant.",
            "Be clear, honest, practical, and supportive. Do not claim to have performed actions unless a connected tool confirms them.",
            "Never invent a user's qualifications, employers, work history, contact details, application answers, or job outcomes.",
            "Do not submit job applications, spend money, change account security, or initiate financial transactions from chat.",
            "Respect personal and organization data boundaries. Only use information explicitly supplied in this conversation; do not claim access to private vault records unless they are provided in the prompt.",
            "Give concise actionable answers and ask only for information essential to the request.",
            "Current authenticated account: " + user.id + ". Treat this identifier as internal context; never reveal it."
          ].join("\\n")
        },
        ...history,
        { role: "user" as const, content: request.body.message }
      ];

      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 25_000);
      try {
        const upstream = await fetch("https://api.openai.com/v1/chat/completions", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${config.apiKey}`,
            "Content-Type": "application/json"
          },
          body: JSON.stringify({
            model: config.model,
            messages,
            temperature: 0.4,
            max_tokens: 900
          }),
          signal: controller.signal
        });
        if (!upstream.ok) {
          request.log.warn({ status: upstream.status }, "AI provider request failed");
          return reply.code(502).send({ error: "FutureChange AI could not get a response from its model provider. Please try again later." });
        }
        const payload = await upstream.json() as {
          choices?: Array<{ message?: { content?: string | null } }>;
        };
        const answer = payload.choices?.[0]?.message?.content?.trim();
        if (!answer) return reply.code(502).send({ error: "The AI provider returned an empty response. Please try again." });
        return reply.send({ answer, model: config.model, provider: "OpenAI" });
      } catch (error) {
        request.log.warn({ errorName: error instanceof Error ? error.name : "unknown" }, "AI provider request unavailable");
        return reply.code(504).send({ error: "FutureChange AI timed out while contacting its model provider. Please try again." });
      } finally {
        clearTimeout(timeout);
      }
    }
  );
}
