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
  const timeout = setTimeout(() => controller.abort(), 5000);
  try {
    const headers: Record<string, string> = {
      "Content-Type": "application/json"
    };
    if (apiKey && apiKey.trim().length > 0) {
      headers.Authorization = `Bearer ${apiKey.trim()}`;
    }
    const response = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: controller.signal
    });
    if (!response.ok) {
      throw new Error(`Delivery gateway rejected request (${response.status}).`);
    }
  } finally {
    clearTimeout(timeout);
  }
}

export function createEnvContactDeliveryProvider(): ContactDeliveryProvider {
  const nodeEnv = process.env.NODE_ENV;
  const emailUrl = parseValidatedWebhookUrl(process.env.EMAIL_DELIVERY_WEBHOOK_URL, nodeEnv);
  const emailKey = process.env.EMAIL_DELIVERY_API_KEY;
  const smsUrl = parseValidatedWebhookUrl(process.env.SMS_DELIVERY_WEBHOOK_URL, nodeEnv);
  const smsKey = process.env.SMS_DELIVERY_API_KEY;

  return {
    isEmailConfigured() {
      return Boolean(emailUrl);
    },
    isSmsConfigured() {
      return Boolean(smsUrl);
    },
    async sendEmailVerification(payload) {
      if (!emailUrl) {
        throw new Error("Email verification delivery provider is not configured.");
      }
      await postWebhook(emailUrl, emailKey, {
        channel: "email",
        kind: "verification_code",
        to: payload.to,
        code: payload.code,
        purpose: payload.purpose
      });
    },
    async sendEmailSecurityNotice(payload) {
      if (!emailUrl) {
        return;
      }
      await postWebhook(emailUrl, emailKey, {
        channel: "email",
        kind: "security_notice",
        to: payload.to,
        subject: payload.subject,
        eventSummary: payload.eventSummary
      });
    },
    async sendPhoneOtp(payload) {
      if (!smsUrl) {
        throw new Error("SMS OTP delivery provider is not configured.");
      }
      await postWebhook(smsUrl, smsKey, {
        channel: "phone",
        kind: "otp_code",
        to: payload.to,
        code: payload.code,
        purpose: payload.purpose
      });
    },
    async sendPhoneSecurityNotice(payload) {
      if (!smsUrl) {
        return;
      }
      await postWebhook(smsUrl, smsKey, {
        channel: "phone",
        kind: "security_notice",
        to: payload.to,
        message: payload.message
      });
    }
  };
}
