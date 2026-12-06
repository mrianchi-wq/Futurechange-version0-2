import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from "node:crypto";

const EPHEMERAL_DEV_FINANCE_KEY = randomBytes(32);

function resolveFinanceKey(): Buffer {
  const raw = process.env.FINANCE_DATA_ENCRYPTION_KEY?.trim();
  if (raw && raw.length > 0) {
    return createHash("sha256").update(raw, "utf8").digest();
  }
  if (process.env.NODE_ENV === "production") {
    throw new Error("FINANCE_DATA_ENCRYPTION_KEY must be configured in production.");
  }
  return EPHEMERAL_DEV_FINANCE_KEY;
}

export function normalizeBankAccountNumber(raw: string): string {
  return raw.replace(/[\s-]/g, "").trim();
}

export function isValidBankAccountNumber(value: string): boolean {
  return /^\d{9,18}$/.test(value);
}

export function normalizeIfscCode(raw: string): string {
  return raw.trim().toUpperCase();
}

export function isValidIfscCode(value: string): boolean {
  return /^[A-Z]{4}0[A-Z0-9]{6}$/.test(value);
}

export function normalizeUpiId(raw: string): string {
  return raw.trim().toLowerCase();
}

export function isValidUpiId(value: string): boolean {
  return value.length <= 120 && /^[a-z0-9._-]{2,64}@[a-z0-9.-]{2,64}$/.test(value);
}

const INDIAN_BANK_PREFIXES: Record<string, string> = {
  HDFC: "HDFC Bank",
  ICIC: "ICICI Bank",
  SBIN: "State Bank of India",
  UTIB: "Axis Bank",
  AXIS: "Axis Bank",
  KKBK: "Kotak Mahindra Bank",
  YESB: "Yes Bank",
  IDFB: "IDFC FIRST Bank",
  BARB: "Bank of Baroda",
  CNRB: "Canara Bank",
  PUNB: "Punjab National Bank",
  UBIN: "Union Bank of India",
  IOBA: "Indian Overseas Bank",
  INDB: "IndusInd Bank",
  FDRL: "Federal Bank",
  RATN: "RBL Bank",
  PYTM: "Paytm Payments Bank",
  AIRP: "Airtel Payments Bank",
  SCBL: "Standard Chartered Bank",
  HSBC: "HSBC India",
  CITI: "Citibank India"
};

export function resolveIndianBankFromIfsc(ifsc: string): { bankName: string; branchLabel: string } {
  const normalized = normalizeIfscCode(ifsc);
  const prefix = normalized.slice(0, 4);
  const bankName = INDIAN_BANK_PREFIXES[prefix] ?? `${prefix} Scheduled Commercial Bank`;
  return {
    bankName,
    branchLabel: `Branch ${normalized.slice(5)}`
  };
}

export function encryptBankAccountNumber(accountNumber: string): string {
  const key = resolveFinanceKey();
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(accountNumber, "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `v1:${iv.toString("hex")}:${authTag.toString("hex")}:${ciphertext.toString("hex")}`;
}

export function decryptBankAccountNumber(encryptedPayload: string): string {
  const parts = encryptedPayload.split(":");
  if (parts.length !== 4 || parts[0] !== "v1") {
    throw new Error("Invalid encrypted bank account payload format.");
  }
  const key = resolveFinanceKey();
  const iv = Buffer.from(parts[1], "hex");
  const authTag = Buffer.from(parts[2], "hex");
  const ciphertext = Buffer.from(parts[3], "hex");
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
}

export function hashFinancialIdentifier(kind: "bank" | "upi", normalizedValue: string): string {
  const key = resolveFinanceKey();
  return createHmac("sha256", key).update(`${kind}:${normalizedValue}`, "utf8").digest("hex");
}

export function maskBankAccountNumber(last4: string): string {
  return `••••••${last4}`;
}

export function maskEmailForReferral(email: string): string {
  const [local, domain] = email.split("@");
  if (!local || !domain) return "***";
  const prefix = local.slice(0, Math.min(2, local.length));
  return `${prefix}***@${domain}`;
}
