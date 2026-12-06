import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import { loadSession } from "./auth.js";

type ChatBody = { prompt: string };
type GeminiResponse = {
  candidates?: Array<{
    content?: { parts?: Array<{ text?: string }> };
    finishReason?: string;
  }>;
  error?: { message?: string; status?: string };
};

export async function registerAiAssistantRoutes(app: FastifyInstance, pool: Pool): Promise<void> {
  app.post<{ Body: ChatBody }>(
    "/ai/chat",
    {
      config: { rateLimit: { max: 12, timeWindow: "1 minute" } },
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["prompt"],
          properties: { prompt: { type: "string", minLength: 1, maxLength: 2000 } }
        }
      }
    },
    async (request: FastifyRequest<{ Body: ChatBody }>, reply: FastifyReply) => {
      const user = await loadSession(pool, request);
      if (!user) return reply.code(401).send({ error: "Sign in to use FutureChange AI." });

      const apiKey = process.env.GEMINI_API_KEY?.trim();
      if (!apiKey) {
        return reply.code(503).send({
          error: "The AI provider is not configured on the FutureChange server yet."
        });
      }

      const prompt = request.body.prompt.trim();
      if (!prompt) return reply.code(400).send({ error: "Enter a message first." });

      const model = process.env.GEMINI_MODEL?.trim() || "gemini-3.8-flash";
      const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
      let response: Response;
      try {
        response = await fetch(endpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-goog-api-key": apiKey
          },
          body: JSON.stringify({
            systemInstruction: {
              parts: [{
                text: "You are FutureChange AI, a helpful career and recruitment assistant. Give clear, honest, practical answers. Do not claim to apply for jobs, submit forms, access accounts, or change user data. Never invent job vacancies, application status, qualifications, or completed actions. Ask for clarification when needed."
              }]
            },
            contents: [{ role: "user", parts: [{ text: prompt }] }],
            generationConfig: { temperature: 0.4, maxOutputTokens: 900 }
          }),
          signal: AbortSignal.timeout(30000)
        });
      } catch {
        return reply.code(502).send({ error: "The AI provider could not be reached. Please try again." });
      }

      const payload = await response.json().catch(() => null) as GeminiResponse | null;
      if (!response.ok) {
        if (response.status === 429) {
          return reply.code(429).send({ error: "The free AI usage limit has been reached. Please try again later." });
        }
        if (response.status === 401 || response.status === 403) {
          return reply.code(502).send({ error: "The server's AI provider key was rejected. Check its server-side configuration." });
        }
        return reply.code(502).send({ error: "The AI provider returned an error. Please try again later." });
      }

      const answer = payload?.candidates?.[0]?.content?.parts
        ?.map(part => part.text ?? "")
        .join("")
        .trim();
      if (!answer) {
        return reply.code(502).send({ error: "The AI provider returned no text response." });
      }

      return reply.send({ answer, provider: "Google Gemini", model });
    }
  );
}
