export type EmailVerificationPayload = {
  to: string;
  code: string;
  purpose: string;
};

export type EmailSecurityNoticePayload = {
  to: string;
  subject: string;
  eventSummary: string;
};

export type PhoneOtpPayload = {
  to: string;
  code: string;
  purpose: string;
};

export type PhoneSecurityNoticePayload = {
  to: string;
  message: string;
};

export interface ContactDeliveryProvider {
  isEmailConfigured(): boolean;
  isSmsConfigured(): boolean;
  sendEmailVerification(payload: EmailVerificationPayload): Promise<void>;
  sendEmailSecurityNotice(payload: EmailSecurityNoticePayload): Promise<void>;
  sendPhoneOtp(payload: PhoneOtpPayload): Promise<void>;
  sendPhoneSecurityNotice(payload: PhoneSecurityNoticePayload): Promise<void>;
}

function parseValidatedWebhookUrl(raw: string | undefined, nodeEnv: string | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    const allowHttpLocal = nodeEnv !== "production" && (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost");
    if (parsed.protocol !== "https:" && !(allowHttpLocal && parsed.protocol === "http:")) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

async function postWebhook(url: string, apiKey: string | undefined, body: Record<string, unknown>): Promise<void> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);
  try {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (apiKey?.trim()) headers.Authorization = `Bearer ${apiKey.trim()}`;
    const response = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: controller.signal
    });
    if (!response.ok) throw new Error(`Delivery gateway rejected request (${response.status}).`);
  } finally {
    clearTimeout(timeout);
  }
}

function escapeHtml(value: string): string {
  const entities: Record<string, string> = {
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  };
  return value.replace(/[&<>"']/g, character => entities[character] ?? character);
}

type ResendConfig = { apiKey: string; from: string };

async function sendWithResend(config: ResendConfig, to: string, subject: string, text: string, html: string): Promise<void> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);
  try {
    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${config.apiKey}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ from: config.from, to: [to], subject, text, html }),
      signal: controller.signal
    });
    if (!response.ok) {
      // Do not include provider response bodies: they can contain recipient or account details.
      throw new Error(`Email provider rejected the message (${response.status}). Check the email sender configuration.`);
    }
  } finally {
    clearTimeout(timeout);
  }
}

export function createEnvContactDeliveryProvider(): ContactDeliveryProvider {
  const nodeEnv = process.env.NODE_ENV;
  const resendKey = process.env.RESEND_API_KEY?.trim();
  const resendFrom = process.env.EMAIL_FROM?.trim();
  const resend: ResendConfig | null = resendKey && resendFrom && resendFrom.includes("@")
    ? { apiKey: resendKey, from: resendFrom }
    : null;
  const emailUrl = parseValidatedWebhookUrl(process.env.EMAIL_DELIVERY_WEBHOOK_URL, nodeEnv);
  const emailKey = process.env.EMAIL_DELIVERY_API_KEY;
  const smsUrl = parseValidatedWebhookUrl(process.env.SMS_DELIVERY_WEBHOOK_URL, nodeEnv);
  const smsKey = process.env.SMS_DELIVERY_API_KEY;

  return {
    isEmailConfigured() {
      return Boolean(resend || emailUrl);
    },
    isSmsConfigured() {
      return Boolean(smsUrl);
    },
    async sendEmailVerification(payload) {
      const purpose = payload.purpose.replace(/[_-]+/g, " ");
      const text = `Your FutureChange verification code is ${payload.code}. It expires in 10 minutes. If you did not request this, you can ignore this email.`;
      const html = `<div style="font-family:Arial,sans-serif;max-width:520px;margin:auto;color:#211b32"><h2>FutureChange security verification</h2><p>Use this code to ${escapeHtml(purpose)}:</p><p style="font-size:30px;font-weight:700;letter-spacing:8px">${escapeHtml(payload.code)}</p><p>This code expires in 10 minutes. Never share it with anyone.</p><p>If you did not request this, you can ignore this email.</p></div>`;
      if (resend) {
        await sendWithResend(resend, payload.to, "Your FutureChange verification code", text, html);
        return;
      }
      if (!emailUrl) throw new Error("Email delivery is not configured. Set RESEND_API_KEY and EMAIL_FROM, or configure the email webhook.");
      await postWebhook(emailUrl, emailKey, {
        channel: "email", kind: "verification_code", to: payload.to,
        code: payload.code, purpose: payload.purpose
      });
    },
    async sendEmailSecurityNotice(payload) {
      const text = `${payload.eventSummary}\n\nIf you did not make this change, contact FutureChange support immediately.`;
      const html = `<div style="font-family:Arial,sans-serif;max-width:520px;margin:auto;color:#211b32"><h2>${escapeHtml(payload.subject)}</h2><p>${escapeHtml(payload.eventSummary)}</p><p>If you did not make this change, contact FutureChange support immediately.</p></div>`;
      if (resend) {
        await sendWithResend(resend, payload.to, payload.subject, text, html);
        return;
      }
      if (emailUrl) {
        await postWebhook(emailUrl, emailKey, {
          channel: "email", kind: "security_notice", to: payload.to,
          subject: payload.subject, eventSummary: payload.eventSummary
        });
      }
    },
    async sendPhoneOtp(payload) {
      if (!smsUrl) throw new Error("SMS OTP delivery provider is not configured.");
      await postWebhook(smsUrl, smsKey, {
        channel: "phone", kind: "otp_code", to: payload.to,
        code: payload.code, purpose: payload.purpose
      });
    },
    async sendPhoneSecurityNotice(payload) {
      if (!smsUrl) return;
      await postWebhook(smsUrl, smsKey, {
        channel: "phone", kind: "security_notice", to: payload.to, message: payload.message
      });
    }
  };
}
