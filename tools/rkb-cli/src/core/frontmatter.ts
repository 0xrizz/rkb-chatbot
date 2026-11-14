import YAML from "yaml";

export interface FrontmatterParseResult<T = Record<string, unknown>> {
  data: T;
  body: string;
  doc: YAML.Document;
  raw: string;
}

/**
 * Splits markdown content into raw frontmatter string and markdown body.
 */
export function splitFrontmatter(content: string): {
  fmText: string | null;
  body: string;
  hasFrontmatter: boolean;
} {
  const matchWithBody = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
  if (matchWithBody) {
    return {
      fmText: matchWithBody[1],
      body: matchWithBody[2],
      hasFrontmatter: true,
    };
  }

  const matchNoBody = content.match(/^---\r?\n([\s\S]*?)\r?\n---$/);
  if (matchNoBody) {
    return {
      fmText: matchNoBody[1],
      body: "",
      hasFrontmatter: true,
    };
  }

  return {
    fmText: null,
    body: content,
    hasFrontmatter: false,
  };
}

/**
 * CST Document wrapper for non-destructive frontmatter manipulation.
 */
export class FrontmatterDocument<T = Record<string, unknown>> {
  public doc: YAML.Document;
  public body: string;
  public hasFrontmatter: boolean;
  public eol: string;

  constructor(doc: YAML.Document, body: string, hasFrontmatter: boolean, eol: string = "\n") {
    this.doc = doc;
    this.body = body;
    this.hasFrontmatter = hasFrontmatter;
    this.eol = eol;
  }

  get<V = unknown>(key: string): V | undefined {
    const val = this.doc.get(key);
    return (val as V) ?? undefined;
  }

  set(key: string, value: unknown): this {
    this.doc.set(key, value);
    this.hasFrontmatter = true;
    return this;
  }

  delete(key: string): boolean {
    return this.doc.delete(key);
  }

  getData(): T {
    const js = this.doc.toJS();
    if (!js || typeof js !== "object" || Array.isArray(js)) {
      return {} as T;
    }
    return js as T;
  }

  getBody(): string {
    return this.body;
  }

  setBody(body: string): void {
    this.body = body;
  }

  toString(): string {
    if (!this.hasFrontmatter && this.doc.contents === null) {
      return this.body;
    }

    const fmStr = this.doc.toString();
    const formattedFm =
      fmStr.endsWith("\n") || fmStr.endsWith("\r\n") ? fmStr : `${fmStr}${this.eol}`;

    let bodyPart = this.body;
    if (!bodyPart.startsWith("\n") && !bodyPart.startsWith("\r\n") && bodyPart.length > 0) {
      bodyPart = `${this.eol}${bodyPart}`;
    }

    return `---${this.eol}${formattedFm}---${this.eol}${bodyPart}`;
  }
}

/**
 * Parses markdown content into a CST-backed FrontmatterDocument.
 */
export function parseFrontmatterDocument<T = Record<string, unknown>>(
  content: string
): FrontmatterDocument<T> {
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const { fmText, body, hasFrontmatter } = splitFrontmatter(content);

  const doc = fmText !== null ? YAML.parseDocument(fmText) : new YAML.Document();

  return new FrontmatterDocument<T>(doc, body, hasFrontmatter, eol);
}

/**
 * Reads and returns parsed frontmatter and body from markdown content.
 */
export function readFrontmatter<T = Record<string, unknown>>(
  content: string
): FrontmatterParseResult<T> {
  const { fmText, body } = splitFrontmatter(content);
  const raw = fmText ?? "";
  const doc = fmText !== null ? YAML.parseDocument(fmText) : new YAML.Document();
  const data = (doc.toJS() ?? {}) as T;

  return {
    data: typeof data === "object" && !Array.isArray(data) ? data : ({} as T),
    body,
    doc,
    raw,
  };
}

/**
 * Non-destructively mutates keys in a markdown file's frontmatter.
 * Preserves YAML comments, blank lines, and the markdown body intact.
 */
export function mutateFrontmatter(
  content: string,
  updates: Record<string, unknown>
): string {
  const doc = parseFrontmatterDocument(content);
  for (const [key, value] of Object.entries(updates)) {
    doc.set(key, value);
  }
  return doc.toString();
}
