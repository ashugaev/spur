import type { ConsentDecision } from "./review-interface-consent.js";
import type { TelegramPhoto } from "./telegram-source-state.js";
import type { SessionView, SourceReplyButton } from "./types.js";

/** A question an agent declared with `task-status needs_input --question`. */
export interface QuestionRequest {
  id: string;
  question: string;
  options: SourceReplyButton[];
  /** Artifact-relative ids under the session artifacts dir. */
  images: string[];
}

/** The one pending request a session shows; precedence consent > question > menu. */
export type SessionRequestView =
  | ({ kind: "question" } & QuestionRequest)
  | { kind: "menu"; id: string; question: string; options: { text: string; index: number }[] }
  | {
      kind: "consent";
      id: string;
      summary: string;
      surfaces: string[];
      manifestArtifact: string;
      images: string[];
    };

/** Answers accepted on POST /sessions/:id/answer, exactly one body shape each. */
export type HttpRequestAnswer =
  | { kind: "native"; optionIndex: number }
  | { kind: "menu"; menuId: string; optionIndex: number }
  | { kind: "option"; requestId: string; value: string }
  | { kind: "text"; requestId: string; text: string }
  | { kind: "consent_decision"; challenge: string; decision: "approved" | "rejected" };

/** One service answer path for every source (Telegram, web UI, CLI, MCP). */
export type RequestAnswer = Exclude<HttpRequestAnswer, { kind: "native" }>;

export type AttentionKind = "needs_input" | "error" | "rate_limited";

export type SessionAttentionEvent =
  | {
      kind: "attention";
      sessionId: string;
      attention: AttentionKind;
      origin: "declared" | "detected";
      request?: SessionRequestView;
      view: Pick<
        SessionView,
        "id" | "slots" | "error" | "tmuxSession" | "state" | "agent" | "project"
      >;
    }
  | { kind: "request_answered"; sessionId: string; requestId: string };

export class RequestSupersededError extends Error {
  readonly statusCode = 409;
  readonly code = "request_superseded";
}

export class InvalidRequestAnswerError extends Error {
  readonly statusCode = 400;
  readonly code = "invalid_answer";
}
export const MAX_REQUEST_QUESTION = 500;
export const MAX_REQUEST_ANSWER_TEXT = 4000;
export const MAX_CHOICE_OPTIONS = 8;
const MAX_CHOICE_TEXT = 64;
const MAX_CHOICE_VALUE = 200;
export const MAX_REQUEST_IMAGES = 10;
export const MAX_IMAGE_BYTES = 10_000_000;
const MAX_IMAGE_SIDES = 10_000;
const MAX_IMAGE_RATIO = 20;
const IMAGE_TYPES = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
} as const satisfies Record<string, TelegramPhoto["contentType"]>;

type Fail = (message: string) => never;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Choice buttons from an HTTP body: up to 8, label 1-64, value 1-200, unique labels. */
export function parseChoiceOptions(raw: unknown, fail: Fail): SourceReplyButton[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) return fail("buttons must be an array");
  if (raw.length > MAX_CHOICE_OPTIONS)
    return fail(`buttons must hold at most ${MAX_CHOICE_OPTIONS} entries`);
  const buttons: SourceReplyButton[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    const record = isRecord(entry) ? entry : {};
    const text = typeof record["text"] === "string" ? record["text"].trim() : "";
    if (!text || text.length > MAX_CHOICE_TEXT)
      return fail(`button text must be 1-${MAX_CHOICE_TEXT} characters`);
    const value = typeof record["value"] === "string" ? record["value"].trim() : "";
    if (!value || value.length > MAX_CHOICE_VALUE)
      return fail(`button value must be 1-${MAX_CHOICE_VALUE} characters`);
    if (seen.has(text)) return fail(`button text must be unique: ${text}`);
    seen.add(text);
    buttons.push({ text, value });
  }
  return buttons;
}

/** Width and height from the format header, or null when the bytes are not that format. */
function imageDimensions(
  bytes: Buffer,
  contentType: TelegramPhoto["contentType"],
): { width: number; height: number } | null {
  const ascii = (start: number, end: number): string => bytes.toString("latin1", start, end);
  if (contentType === "image/png") {
    if (bytes.length < 24 || ascii(0, 8) !== "\x89PNG\r\n\x1a\n" || ascii(12, 16) !== "IHDR") {
      return null;
    }
    return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  }
  if (contentType === "image/webp") {
    if (bytes.length < 30 || ascii(0, 4) !== "RIFF" || ascii(8, 12) !== "WEBP") return null;
    const chunk = ascii(12, 16);
    if (chunk === "VP8 " && bytes.readUIntBE(23, 3) === 0x9d012a) {
      return { width: bytes.readUInt16LE(26) & 0x3fff, height: bytes.readUInt16LE(28) & 0x3fff };
    }
    if (chunk === "VP8L" && bytes[20] === 0x2f) {
      const bits = bytes.readUInt32LE(21);
      return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
    }
    if (chunk === "VP8X") {
      return { width: bytes.readUIntLE(24, 3) + 1, height: bytes.readUIntLE(27, 3) + 1 };
    }
    return null;
  }
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  // JPEG: walk the marker segments to the first start-of-frame.
  let offset = 2;
  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xff) return null;
    const marker = bytes[offset + 1] as number;
    if (marker === 0xff) {
      offset += 1;
      continue;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      offset += 2;
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) return null;
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (offset + 9 > bytes.length) return null;
      return { height: bytes.readUInt16BE(offset + 5), width: bytes.readUInt16BE(offset + 7) };
    }
    const length = bytes.readUInt16BE(offset + 2);
    if (length < 2) return null;
    offset += 2 + length;
  }
  return null;
}

/** Content type for an accepted image name, or undefined. */
export function imageContentType(name: string): TelegramPhoto["contentType"] | undefined {
  if (!name.includes(".")) return undefined;
  const extension = name.slice(name.lastIndexOf(".") + 1).toLowerCase();
  return Object.hasOwn(IMAGE_TYPES, extension)
    ? IMAGE_TYPES[extension as keyof typeof IMAGE_TYPES]
    : undefined;
}

/**
 * Validates images against one count cap and one total-byte cap: png/jpg/jpeg/webp,
 * readable header, width+height and side ratio in bounds. `read` yields the bytes.
 */
export function parseImages<T>(
  entries: readonly T[],
  limits: { maxCount: number; maxBytes: number },
  read: (entry: T) => { name: string; bytes: Buffer },
  fail: Fail,
): TelegramPhoto[] {
  if (entries.length > limits.maxCount)
    return fail(`images must hold at most ${limits.maxCount} entries`);
  const photos: TelegramPhoto[] = [];
  let totalBytes = 0;
  for (const entry of entries) {
    const { name, bytes } = read(entry);
    const contentType = imageContentType(name);
    if (!contentType) return fail(`image name must end in .png, .jpg, .jpeg or .webp: ${name}`);
    totalBytes += bytes.length;
    if (totalBytes > limits.maxBytes)
      return fail(`images must total at most ${limits.maxBytes} bytes`);
    const size = imageDimensions(bytes, contentType);
    if (!size || size.width === 0 || size.height === 0)
      return fail(
        `image is not a readable ${name.slice(name.lastIndexOf(".") + 1).toLowerCase()} file: ${name}`,
      );
    if (
      size.width + size.height > MAX_IMAGE_SIDES ||
      Math.max(size.width, size.height) / Math.min(size.width, size.height) > MAX_IMAGE_RATIO
    )
      return fail(
        `image ${name} is ${size.width}x${size.height}; width+height must be at most ${MAX_IMAGE_SIDES} and the side ratio at most ${MAX_IMAGE_RATIO}`,
      );
    photos.push({ name, contentType, data: bytes });
  }
  return photos;
}

/** The question part of a task-status body: present only for needs_input. */
export function parseRequestDeclaration(
  value: Record<string, unknown>,
  fail: Fail,
):
  | {
      question: string;
      options: SourceReplyButton[];
      images: string[];
      interfaceManifest?: unknown;
    }
  | undefined {
  const { question, options, images, interfaceManifest } = value;
  if (question === undefined) {
    if (options !== undefined || images !== undefined || interfaceManifest !== undefined)
      return fail("options, images and interfaceManifest require a question");
    return undefined;
  }
  if (value.state !== "needs_input") return fail("question requires state needs_input");
  if (interfaceManifest !== undefined && options !== undefined)
    return fail("interface approval owns its options");
  const text = typeof question === "string" ? question.trim() : "";
  if (!text || text.length > MAX_REQUEST_QUESTION)
    return fail(`question must be 1-${MAX_REQUEST_QUESTION} characters`);
  if (images !== undefined && !Array.isArray(images)) return fail("images must be an array");
  const ids = (images ?? []) as unknown[];
  if (ids.length > MAX_REQUEST_IMAGES)
    return fail(`images must hold at most ${MAX_REQUEST_IMAGES} entries`);
  if (!ids.every((id): id is string => typeof id === "string" && id.length > 0))
    return fail("images must be artifact ids");
  return {
    question: text,
    options: parseChoiceOptions(options, fail),
    images: ids,
    ...(interfaceManifest !== undefined ? { interfaceManifest } : {}),
  };
}

/** Exactly one answer body shape, else InvalidRequestAnswerError. */
export function parseRequestAnswerBody(value: unknown): HttpRequestAnswer {
  const fail = (message: string): never => {
    throw new InvalidRequestAnswerError(message);
  };
  if (!isRecord(value)) return fail("Expected an answer object");
  const keys = Object.keys(value).sort().join(",");
  const id = (field: string): string => {
    const raw = value[field];
    return typeof raw === "string" && raw.trim() ? raw.trim() : fail(`${field} must be a string`);
  };
  const index = (): number => {
    const raw = value.optionIndex;
    return typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0
      ? raw
      : fail("optionIndex must be a nonnegative integer");
  };
  switch (keys) {
    case "optionIndex":
      return { kind: "native", optionIndex: index() };
    case "menuId,optionIndex":
      return { kind: "menu", menuId: id("menuId"), optionIndex: index() };
    case "requestId,value":
      return { kind: "option", requestId: id("requestId"), value: id("value") };
    case "requestId,text": {
      const text = typeof value.text === "string" ? value.text.trim() : "";
      if (!text || text.length > MAX_REQUEST_ANSWER_TEXT)
        return fail(`text must be 1-${MAX_REQUEST_ANSWER_TEXT} characters`);
      return { kind: "text", requestId: id("requestId"), text };
    }
    case "challenge,decision": {
      const decision = value.decision;
      if (decision !== "approved" && decision !== "rejected")
        return fail("decision must be approved or rejected");
      return { kind: "consent_decision", challenge: id("challenge"), decision };
    }
    default:
      return fail(
        "Expected exactly one of {optionIndex}, {menuId, optionIndex}, {requestId, value}, {requestId, text}, {challenge, decision}",
      );
  }
}

/** The one text an agent receives for an answer; it names no source. */
export function formatRequestAnswer(
  answer:
    | { kind: "question"; question: string; answer: string }
    | { kind: "consent"; decision: ConsentDecision },
): string {
  return answer.kind === "question"
    ? `Answer to your question: ${answer.question}\n${answer.answer}`
    : `Answer to your interface approval request: ${answer.decision}`;
}
