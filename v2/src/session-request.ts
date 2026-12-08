import type { ConsentDecision } from "./review-interface-consent.js";
import type { TelegramPhoto } from "./telegram-source-state.js";
import type { SessionView, SourceReplyButton } from "./types.js";

/** One choice of a question; description is shown under the label. */
export interface RequestOption extends SourceReplyButton {
  description?: string;
}

/** One question of a request, declared with `task-status needs_input --question`. */
export interface RequestQuestion {
  question: string;
  options: RequestOption[];
  /** Artifact-relative ids under the session artifacts dir. */
  images: string[];
  /** Several options may be picked; requires 2+ options. */
  multiSelect?: true;
}

/** A stored answer to one question. */
export type RequestAnswerValue =
  | { kind: "option"; value: string }
  | { kind: "options"; values: string[] }
  | { kind: "text"; text: string };

/** Ordered questions an agent declared at once; answers.length is the current question. */
export interface QuestionRequest {
  id: string;
  /** Set when the id is minted; kept with it. */
  askedAt: string;
  questions: RequestQuestion[];
  answers: RequestAnswerValue[];
}

/** A question as a view shows it: imageBytes[i] is the size of images[i], null once gone. */
export interface RequestQuestionView extends RequestQuestion {
  imageBytes: (number | null)[];
}

/** The one pending request a session shows; precedence consent > question > menu. */
export type SessionRequestView =
  | ({ kind: "question"; current: number; questions: RequestQuestionView[] } & Omit<
      QuestionRequest,
      "questions"
    >)
  | {
      kind: "menu";
      id: string;
      question: string;
      options: { text: string; index: number; description?: string }[];
    }
  | {
      kind: "consent";
      id: string;
      /** When the approval was proposed. */
      askedAt: string;
      summary: string;
      surfaces: string[];
      manifestArtifact: string;
      images: string[];
      /** Size of each images entry, null once the artifact is gone. */
      imageBytes: (number | null)[];
    };

/** Answers accepted on POST /sessions/:id/answer, exactly one body shape each. */
export type HttpRequestAnswer =
  | { kind: "native"; optionIndex: number }
  | { kind: "menu"; menuId: string; optionIndex: number }
  | { kind: "option"; requestId: string; questionIndex: number; value: string }
  | { kind: "options"; requestId: string; questionIndex: number; values: string[] }
  | { kind: "text"; requestId: string; questionIndex: number; text: string }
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
  | { kind: "request_progress"; sessionId: string; requestId: string; questionIndex: number }
  | {
      kind: "request_answered";
      sessionId: string;
      requestId: string;
      /** The last question of a declared request, answered by this answer. */
      questionIndex?: number;
    };

export class RequestSupersededError extends Error {
  readonly statusCode = 409;
  readonly code = "request_superseded";
  /** request: the request is gone or replaced; index: it is current at another question. */
  constructor(
    message: string,
    readonly reason: "request" | "index" = "request",
  ) {
    super(message);
  }
}

export class InvalidRequestAnswerError extends Error {
  readonly statusCode = 400;
  readonly code = "invalid_answer";
}
export const MAX_REQUEST_QUESTIONS = 10;
export const MAX_REQUEST_QUESTION = 500;
export const MAX_OPTION_DESCRIPTION = 120;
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

/** Choice options of a question: parseChoiceOptions plus an optional 1-120 char description. */
function parseRequestOptions(raw: unknown, fail: Fail): RequestOption[] {
  const buttons = parseChoiceOptions(raw, fail);
  return buttons.map((button, index) => {
    const entry = (raw as unknown[])[index];
    const description = isRecord(entry) ? entry["description"] : undefined;
    if (description === undefined) return button;
    const text = typeof description === "string" ? description.trim() : "";
    if (!text || text.length > MAX_OPTION_DESCRIPTION)
      return fail(`option description must be 1-${MAX_OPTION_DESCRIPTION} characters`);
    return { ...button, description: text };
  });
}

/** A detected menu option description: trimmed, capped at MAX_OPTION_DESCRIPTION, else undefined. */
export function menuOptionDescription(raw: unknown): string | undefined {
  const text = typeof raw === "string" ? raw.trim() : "";
  return text ? text.slice(0, MAX_OPTION_DESCRIPTION) : undefined;
}

/**
 * The questions of a task-status body: present only for needs_input. 1-10
 * questions; images capped per request across all questions. An interface
 * approval holds exactly one question without options.
 */
export function parseRequestDeclaration(
  value: Record<string, unknown>,
  fail: Fail,
): { questions: RequestQuestion[]; interfaceManifest?: unknown } | undefined {
  const { questions, interfaceManifest } = value;
  if (["question", "options", "images"].some((key) => value[key] !== undefined))
    return fail("question, options and images belong in questions[]");
  if (questions === undefined) {
    if (interfaceManifest !== undefined) return fail("interfaceManifest requires a question");
    return undefined;
  }
  if (value.state !== "needs_input") return fail("questions require state needs_input");
  if (
    !Array.isArray(questions) ||
    questions.length === 0 ||
    questions.length > MAX_REQUEST_QUESTIONS
  )
    return fail(`questions must hold 1-${MAX_REQUEST_QUESTIONS} entries`);
  let imageCount = 0;
  const parsed = questions.map((entry): RequestQuestion => {
    if (!isRecord(entry)) return fail("each question must be an object");
    const { question, options, images, multiSelect } = entry;
    const text = typeof question === "string" ? question.trim() : "";
    if (!text || text.length > MAX_REQUEST_QUESTION)
      return fail(`question must be 1-${MAX_REQUEST_QUESTION} characters`);
    if (images !== undefined && !Array.isArray(images)) return fail("images must be an array");
    const ids = (images ?? []) as unknown[];
    imageCount += ids.length;
    if (imageCount > MAX_REQUEST_IMAGES)
      return fail(`images must hold at most ${MAX_REQUEST_IMAGES} entries per request`);
    if (!ids.every((id): id is string => typeof id === "string" && id.length > 0))
      return fail("images must be artifact ids");
    const choices = parseRequestOptions(options, fail);
    if (multiSelect !== undefined && multiSelect !== true) return fail("multiSelect must be true");
    if (multiSelect && choices.length < 2) return fail("multiSelect requires 2 or more options");
    return {
      question: text,
      options: choices,
      images: ids,
      ...(multiSelect ? { multiSelect } : {}),
    };
  });
  if (interfaceManifest !== undefined) {
    const [only] = parsed;
    if (parsed.length !== 1 || !only || only.options.length > 0)
      return fail("interface approval holds exactly one question without options");
    return { questions: parsed, interfaceManifest };
  }
  return { questions: parsed };
}

/** The current question of a request, or undefined once every question has an answer. */
export function currentQuestion(request: QuestionRequest): RequestQuestion | undefined {
  return request.questions[request.answers.length];
}

/**
 * Checks an answer against the question it names: option needs a single-choice
 * question and one of its values; options a multiSelect question and 1..n unique
 * values of it; text fits any question. InvalidRequestAnswerError otherwise.
 */
export function requestAnswerValue(
  question: RequestQuestion,
  answer: Extract<RequestAnswer, { kind: "option" | "options" | "text" }>,
): RequestAnswerValue {
  const fail = (message: string): never => {
    throw new InvalidRequestAnswerError(message);
  };
  const known = new Set(question.options.map((option) => option.value));
  if (answer.kind === "text") return { kind: "text", text: answer.text };
  if (answer.kind === "option") {
    if (question.multiSelect) return fail("a multiSelect question takes values");
    if (!known.has(answer.value)) return fail("value is not an option of this question");
    return { kind: "option", value: answer.value };
  }
  if (!question.multiSelect) return fail("values need a multiSelect question");
  if (new Set(answer.values).size !== answer.values.length) return fail("values must be unique");
  if (!answer.values.every((value) => known.has(value)))
    return fail("values must be options of this question");
  return { kind: "options", values: answer.values };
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
  const index = (field: "optionIndex" | "questionIndex"): number => {
    const raw = value[field];
    return typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0
      ? raw
      : fail(`${field} must be a nonnegative integer`);
  };
  switch (keys) {
    case "optionIndex":
      return { kind: "native", optionIndex: index("optionIndex") };
    case "menuId,optionIndex":
      return { kind: "menu", menuId: id("menuId"), optionIndex: index("optionIndex") };
    case "questionIndex,requestId,value":
      return {
        kind: "option",
        requestId: id("requestId"),
        questionIndex: index("questionIndex"),
        value: id("value"),
      };
    case "questionIndex,requestId,values": {
      const raw = value.values;
      if (
        !Array.isArray(raw) ||
        raw.length === 0 ||
        raw.length > MAX_CHOICE_OPTIONS ||
        !raw.every((entry): entry is string => typeof entry === "string" && !!entry.trim())
      )
        return fail(`values must hold 1-${MAX_CHOICE_OPTIONS} option values`);
      return {
        kind: "options",
        requestId: id("requestId"),
        questionIndex: index("questionIndex"),
        values: raw.map((entry) => entry.trim()),
      };
    }
    case "questionIndex,requestId,text": {
      const text = typeof value.text === "string" ? value.text.trim() : "";
      if (!text || text.length > MAX_REQUEST_ANSWER_TEXT)
        return fail(`text must be 1-${MAX_REQUEST_ANSWER_TEXT} characters`);
      return {
        kind: "text",
        requestId: id("requestId"),
        questionIndex: index("questionIndex"),
        text,
      };
    }
    case "challenge,decision": {
      const decision = value.decision;
      if (decision !== "approved" && decision !== "rejected")
        return fail("decision must be approved or rejected");
      return { kind: "consent_decision", challenge: id("challenge"), decision };
    }
    default:
      return fail(
        "Expected exactly one of {optionIndex}, {menuId, optionIndex}, {requestId, questionIndex, value}, {requestId, questionIndex, values}, {requestId, questionIndex, text}, {challenge, decision}",
      );
  }
}

/** One answer line: option value, values joined, text, or "Other: " text on a choice question. */
function answerLine(question: RequestQuestion, answer: RequestAnswerValue): string {
  if (answer.kind === "option") return answer.value;
  if (answer.kind === "options") return answer.values.join(", ");
  return question.options.length > 0 ? `Other: ${answer.text}` : answer.text;
}

const ANSWERS_HEADER = "Answers to your questions:";

function answersBlock(request: QuestionRequest): string {
  const lines = request.questions.flatMap((question, index) => {
    const answer = request.answers[index];
    return [
      `${index + 1}. ${question.question}`,
      answer ? answerLine(question, answer) : "(unanswered)",
    ];
  });
  return [ANSWERS_HEADER, ...lines].join("\n");
}

/** The one text an agent receives for an answer; it names no source. */
export function formatRequestAnswer(
  answer:
    | { kind: "questions"; request: QuestionRequest }
    | { kind: "consent"; decision: ConsentDecision },
): string {
  return answer.kind === "questions"
    ? answersBlock(answer.request)
    : `Answer to your interface approval request: ${answer.decision}`;
}

/**
 * The answers a request held when a delivery retired it before its last
 * answer, or undefined when it holds none. Unanswered questions read "(unanswered)".
 */
export function retiredAnswersBlock(request: QuestionRequest | undefined): string | undefined {
  return request && request.answers.length > 0 ? answersBlock(request) : undefined;
}

/** Whether a queued entry holds this message, bare or behind a retired answers block. */
export function queuedEntryCarries(entry: string, message: string): boolean {
  return (
    entry === message || (entry.startsWith(ANSWERS_HEADER) && entry.endsWith(`\n\n${message}`))
  );
}
