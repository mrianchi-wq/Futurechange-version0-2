import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import { loadSession } from "./auth.js";

type ChatMessage = { role: "user" | "model"; text: string };
type ChatBody = { messages: ChatMessage[] };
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
          required: ["messages"],
          properties: {
            messages: {
              type: "array",
              minItems: 1,
              maxItems: 20,
              items: {
                type: "object",
                additionalProperties: false,
                required: ["role", "text"],
                properties: {
                  role: { type: "string", enum: ["user", "model"] },
                  text: { type: "string", minLength: 1, maxLength: 2000 }
                }
              }
            }
          }
        }
      }
    },
    async (request: FastifyRequest<{ Body: ChatBody }>, reply: FastifyReply) => {
      const user = await loadSession(pool, request);
      if (!user) return reply.code(401).send({ error: "Sign in to use FutureChange AI." });

      const messages = request.body.messages
        .map(message => ({ role: message.role, text: message.text.trim() }))
        .filter(message => message.text.length > 0);
      if (messages.length === 0 || messages[messages.length - 1].role !== "user") {
        return reply.code(400).send({ error: "The latest chat message must be from you." });
      }
      if (messages.reduce((total, message) => total + message.text.length, 0) > 16000) {
        return reply.code(400).send({ error: "This conversation is too long. Start a new chat." });
      }

      const apiKey = process.env.GEMINI_API_KEY?.trim();
      if (!apiKey) {
        return reply.code(503).send({
          error: "The AI provider is not configured on the FutureChange server yet."
        });
      }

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
                text: "You are FutureChange AI, a capable, friendly general-purpose AI assistant. Answer ordinary questions across everyday topics, explain things clearly, reason carefully, and help users complete tasks step by step. You are especially knowledgeable about careers, recruitment, resumes, job searching, and the FutureChange platform. Be honest about uncertainty and current information. Do not claim to browse live websites, submit job applications, access accounts, send messages, or change user data unless a real tool has actually completed that action. Never invent vacancies, application statuses, credentials, or completed actions. Ask a focused clarification only when needed. Protect personal data and discourage users from sharing passwords, API keys, or sensitive identity information."
              }]
            },
            contents: messages.map(message => ({
              role: message.role,
              parts: [{ text: message.text }]
            })),
            generationConfig: { temperature: 0.4, maxOutputTokens: 1200 }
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
