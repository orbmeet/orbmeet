/**
 * Clean, linear-time recursive-descent AsciiMath -> LaTeX compiler and
 * `$...$` / `$$...$$` math-span scanner.
 *
 * Replaces `asciimath2tex` (which had exponential backtracking on nested
 * brackets and required monkey-patching private parser internals). Every input
 * token is consumed at most once, bounded by `MAX_MATH_INPUT_LENGTH` and
 * `MAX_MATH_NESTING_DEPTH`, guaranteeing O(n) latency on every keystroke.
 */

export const MAX_MATH_INPUT_LENGTH = 2_000;
export const MAX_MATH_LATEX_LENGTH = 20_000;
export const MAX_MATH_NESTING_DEPTH = 32;

export type MathSyntax = "asciimath" | "latex";

export interface CompiledMath {
  input: string;
  latex: string;
  syntax: MathSyntax;
}

export interface MathTextSpan {
  type: "text" | "math";
  content: string;
  display?: boolean;
}

// --- Symbol tables ----------------------------------------------------------

const GREEK: Record<string, string> = {
  alpha: "\\alpha", beta: "\\beta", gamma: "\\gamma", delta: "\\delta",
  epsilon: "\\epsilon", varepsilon: "\\varepsilon", zeta: "\\zeta", eta: "\\eta",
  theta: "\\theta", vartheta: "\\vartheta", iota: "\\iota", kappa: "\\kappa",
  lambda: "\\lambda", mu: "\\mu", nu: "\\nu", xi: "\\xi",
  pi: "\\pi", varpi: "\\varpi", rho: "\\rho", varrho: "\\varrho",
  sigma: "\\sigma", varsigma: "\\varsigma", tau: "\\tau", upsilon: "\\upsilon",
  phi: "\\phi", varphi: "\\varphi", chi: "\\chi", psi: "\\psi", omega: "\\omega",
  Gamma: "\\Gamma", Delta: "\\Delta", Theta: "\\Theta", Lambda: "\\Lambda",
  Xi: "\\Xi", Pi: "\\Pi", Sigma: "\\Sigma", Upsilon: "\\Upsilon",
  Phi: "\\Phi", Psi: "\\Psi", Omega: "\\Omega",
};

const OPERATORS: Record<string, string> = {
  sin: "\\sin", cos: "\\cos", tan: "\\tan", csc: "\\csc", sec: "\\sec", cot: "\\cot",
  arcsin: "\\arcsin", arccos: "\\arccos", arctan: "\\arctan",
  sinh: "\\sinh", cosh: "\\cosh", tanh: "\\tanh", coth: "\\coth",
  log: "\\log", ln: "\\ln", exp: "\\exp", det: "\\det", dim: "\\dim",
  gcd: "\\gcd", lcm: "\\operatorname{lcm}", mod: "\\bmod",
  lim: "\\lim", min: "\\min", max: "\\max", sup: "\\sup", inf: "\\inf",
  arg: "\\arg", deg: "\\deg", ker: "\\ker", Pr: "\\Pr",
};

const SYMBOLS: Record<string, string> = {
  ...GREEK,
  ...OPERATORS,
  // Sets & blackboard bold
  NN: "\\mathbb{N}", ZZ: "\\mathbb{Z}", QQ: "\\mathbb{Q}",
  RR: "\\mathbb{R}", CC: "\\mathbb{C}",
  // Logic & quantifiers (truth tables & proofs!)
  and: "\\land", or: "\\lor", not: "\\neg", lnot: "\\neg",
  xor: "\\oplus", iff: "\\iff", implies: "\\implies",
  AA: "\\forall", EE: "\\exists",
  TT: "\\top", FF: "\\bot", bot: "\\bot", top: "\\top",
  // Set & order relations
  in: "\\in", notin: "\\notin", sub: "\\subset", sup2: "\\supset", supset: "\\supset",
  sube: "\\subseteq", supe: "\\supseteq",
  uu: "\\cup", nn: "\\cap", uuu: "\\bigcup", nnn: "\\bigcap",
  emptyset: "\\emptyset",
  // Calculus, big ops, misc
  sum: "\\sum", prod: "\\prod", int: "\\int", oint: "\\oint",
  del: "\\partial", grad: "\\nabla", oo: "\\infty",
  aleph: "\\aleph", hbar: "\\hbar",
  cdot: "\\cdot", cdotp: "\\cdot", xx: "\\times", times: "\\times",
  div: "\\div", pm: "\\pm", mp: "\\mp", circ: "\\circ", oplus: "\\oplus", otimes: "\\otimes",
  neq: "\\neq", le: "\\le", ge: "\\ge", approx: "\\approx", equiv: "\\equiv",
  cong: "\\cong", sim: "\\sim", simeq: "\\simeq", prop: "\\propto",
  perp: "\\perp", parallel: "\\parallel", angle: "\\angle", triangle: "\\triangle",
  therefore: "\\therefore", because: "\\because",
  ldots: "\\ldots", cdots: "\\cdots", vdots: "\\vdots", ddots: "\\ddots",
  quad: "\\quad", qquad: "\\qquad",
  to: "\\to", mapsto: "\\mapsto",
};

const UNARY_FUNCS: Record<string, (arg: string) => string> = {
  sqrt: (a) => `\\sqrt{${a}}`,
  hat: (a) => `\\hat{${a}}`,
  bar: (a) => `\\bar{${a}}`,
  overline: (a) => `\\overline{${a}}`,
  ul: (a) => `\\underline{${a}}`,
  vec: (a) => `\\vec{${a}}`,
  dot: (a) => `\\dot{${a}}`,
  ddot: (a) => `\\ddot{${a}}`,
  tilde: (a) => `\\tilde{${a}}`,
  abs: (a) => `\\left|${a}\\right|`,
  norm: (a) => `\\left\\|${a}\\right\\|`,
  floor: (a) => `\\left\\lfloor ${a} \\right\\rfloor`,
  ceil: (a) => `\\left\\lceil ${a} \\right\\rceil`,
  bb: (a) => `\\mathbf{${a}}`,
  bbb: (a) => `\\mathbb{${a}}`,
  cc: (a) => `\\mathcal{${a}}`,
  tt: (a) => `\\mathtt{${a}}`,
  rm: (a) => `\\mathrm{${a}}`,
  text: (a) => `\\text{${escapeLatexText(a)}}`,
  cancel: (a) => `\\cancel{${a}}`,
};

const BINARY_FUNCS: Record<string, (a: string, b: string) => string> = {
  frac: (a, b) => `\\frac{${a}}{${b}}`,
  root: (n, x) => `\\sqrt[${n}]{${x}}`,
  stackrel: (a, b) => `\\stackrel{${a}}{${b}}`,
  overset: (a, b) => `\\overset{${a}}{${b}}`,
  underset: (a, b) => `\\underset{${a}}{${b}}`,
  binom: (a, b) => `\\binom{${a}}{${b}}`,
};

const MULTI_CHAR_OPS: readonly [string, string][] = [
  ["<=>", "\\iff"],
  ["<->", "\\leftrightarrow"],
  ["|->", "\\mapsto"],
  ["===", "\\equiv"],
  ["!==", "\\not\\equiv"],
  ["...", "\\ldots"],
  ["=>", "\\implies"],
  ["->", "\\to"],
  ["<-", "\\leftarrow"],
  ["<=", "\\le"],
  [">=", "\\ge"],
  ["!=", "\\neq"],
  ["+-", "\\pm"],
  ["-+", "\\mp"],
  ["~~", "\\approx"],
  ["~=", "\\cong"],
  ["<<", "\\ll"],
  [">>", "\\gg"],
  ["**", "\\cdot"],
  ["//", "/"],
  ["O/", "\\emptyset"],
  [":=", "\\coloneqq"],
  ["||", "||"],
  ["|:", "\\langle"],
  [":|", "\\rangle"],
];

function escapeLatexText(text: string): string {
  return text.replace(/[\\{}$&#_%^~]/g, (ch) => {
    if (ch === "\\") return "\\textbackslash{}";
    if (ch === "^") return "\\textasciicircum{}";
    if (ch === "~") return "\\textasciitilde{}";
    return `\\${ch}`;
  });
}

// --- Lexer ------------------------------------------------------------------

type TokenKind =
  | "number"
  | "ident"
  | "text"
  | "lparen"
  | "rparen"
  | "lbrack"
  | "rbrack"
  | "lbrace"
  | "rbrace"
  | "bar"
  | "dbar"
  | "slash"
  | "caret"
  | "underscore"
  | "comma"
  | "semicolon"
  | "op"
  | "eof";

interface Token {
  kind: TokenKind;
  value: string;
  spaceBefore: boolean;
}

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  let spaceBefore = false;
  const n = source.length;
  const push = (kind: TokenKind, value: string): void => {
    tokens.push({ kind, value, spaceBefore });
    spaceBefore = false;
  };

  while (i < n) {
    const ch = source[i];
    if (ch <= " ") {
      spaceBefore = true;
      i += 1;
      continue;
    }

    // Quoted text literal: "if x > 0"
    if (ch === "\"") {
      let j = i + 1;
      let text = "";
      while (j < n && source[j] !== "\"") {
        if (source[j] === "\\" && j + 1 < n) {
          text += source[j + 1];
          j += 2;
        } else {
          text += source[j];
          j += 1;
        }
      }
      push("text", text);
      i = j < n ? j + 1 : n;
      continue;
    }

    // Backslash escape inside AsciiMath: treat as raw LaTeX command token
    if (ch === "\\") {
      let j = i + 1;
      if (j < n && /[A-Za-z]/.test(source[j])) {
        while (j < n && /[A-Za-z]/.test(source[j])) j += 1;
      } else if (j < n) {
        j += 1;
      }
      push("op", source.slice(i, j));
      i = j;
      continue;
    }

    // Numbers (digits with optional decimal point)
    if (ch >= "0" && ch <= "9") {
      let j = i + 1;
      while (j < n && source[j] >= "0" && source[j] <= "9") j += 1;
      if (j + 1 < n && source[j] === "." && source[j + 1] >= "0" && source[j + 1] <= "9") {
        j += 1;
        while (j < n && source[j] >= "0" && source[j] <= "9") j += 1;
      }
      push("number", source.slice(i, j));
      i = j;
      continue;
    }

    // Multi-character operators (longest match first)
    let matchedMulti = false;
    for (const [lit, tex] of MULTI_CHAR_OPS) {
      if (source.startsWith(lit, i)) {
        // Avoid misreading `x<-1` or `x<-.5` as `\leftarrow` when immediately
        // followed by a numeric literal without intervening whitespace.
        if (
          lit === "<-"
          && i + 2 < n
          && ((source[i + 2] >= "0" && source[i + 2] <= "9") || source[i + 2] === ".")
        ) {
          continue;
        }
        if (lit === "||") {
          push("dbar", "||");
        } else {
          push("op", tex);
        }
        i += lit.length;
        matchedMulti = true;
        break;
      }
    }
    if (matchedMulti) continue;

    // Identifiers (ASCII letters)
    if ((ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z")) {
      let j = i + 1;
      while (j < n && ((source[j] >= "A" && source[j] <= "Z") || (source[j] >= "a" && source[j] <= "z"))) {
        j += 1;
      }
      push("ident", source.slice(i, j));
      i = j;
      continue;
    }

    // Single-character punctuation
    switch (ch) {
      case "(": push("lparen", "("); break;
      case ")": push("rparen", ")"); break;
      case "[": push("lbrack", "["); break;
      case "]": push("rbrack", "]"); break;
      case "{": push("lbrace", "{"); break;
      case "}": push("rbrace", "}"); break;
      case "|": push("bar", "|"); break;
      case "/": push("slash", "/"); break;
      case "^": push("caret", "^"); break;
      case "_": push("underscore", "_"); break;
      case ",": push("comma", ","); break;
      case ";": push("semicolon", ";"); break;
      case "*": push("op", "\\cdot"); break;
      case "~": push("op", "\\sim"); break;
      case "%": push("op", "\\%"); break;
      case "&": push("op", "\\&"); break;
      case "#": push("op", "\\#"); break;
      case "$": push("op", "\\$"); break;
      case "'": {
        let j = i + 1;
        while (j < n && source[j] === "'") j += 1;
        push("op", source.slice(i, j));
        i = j;
        continue;
      }
      default: {
        const cp = source.codePointAt(i);
        const char = cp !== undefined ? String.fromCodePoint(cp) : ch;
        push("op", char);
        i += char.length;
        continue;
      }
    }
    i += 1;
  }

  push("eof", "");
  return tokens;
}

// --- Parser -----------------------------------------------------------------

interface ExprResult {
  tex: string;
  /** Inner tex without outer grouping parens (used for frac / scripts / unary args). */
  unwrapped: string;
}

function isGroupOpener(kind: TokenKind): boolean {
  return kind === "lparen" || kind === "lbrack" || kind === "lbrace";
}

function isGroupCloser(kind: TokenKind): boolean {
  return kind === "rparen" || kind === "rbrack" || kind === "rbrace";
}

function matchingCloser(open: TokenKind): TokenKind {
  if (open === "lparen") return "rparen";
  if (open === "lbrack") return "rbrack";
  return "rbrace";
}

function leftDelim(open: TokenKind): string {
  if (open === "lparen") return "(";
  if (open === "lbrack") return "[";
  return "\\{";
}

function rightDelim(close: TokenKind): string {
  if (close === "rparen") return ")";
  if (close === "rbrack") return "]";
  return "\\}";
}

class AsciiMathParser {
  private readonly tokens: Token[];
  private pos = 0;
  private depth = 0;

  constructor(tokens: Token[]) {
    this.tokens = tokens;
  }

  private peek(offset = 0): Token {
    return this.tokens[Math.min(this.pos + offset, this.tokens.length - 1)];
  }

  private next(): Token {
    const tok = this.peek();
    if (this.pos < this.tokens.length - 1) this.pos += 1;
    return tok;
  }

  parseDocument(): string {
    return this.parseExpression(null);
  }

  private parseExpression(stopAt: TokenKind | null): string {
    if (this.depth > MAX_MATH_NESTING_DEPTH) return "";
    this.depth += 1;
    const parts: string[] = [];

    while (this.peek().kind !== "eof") {
      const tok = this.peek();
      if (stopAt !== null && tok.kind === stopAt) break;
      if (stopAt === "bar" && tok.kind === "dbar") {
        this.tokens.splice(
          this.pos,
          1,
          { kind: "bar", value: "|", spaceBefore: tok.spaceBefore },
          { kind: "bar", value: "|", spaceBefore: false },
        );
        break;
      }
      if (stopAt === null && isGroupCloser(tok.kind)) {
        parts.push(this.next().value);
        continue;
      }
      if (tok.kind === "comma" || tok.kind === "semicolon") {
        parts.push(this.next().value);
        continue;
      }
      const before = this.pos;
      const rendered = this.parseFraction(stopAt).tex;
      if (rendered) parts.push(rendered);
      if (this.pos === before) this.next();
    }

    this.depth -= 1;
    return parts.join(" ");
  }

  private parseFraction(stopAt: TokenKind | null): ExprResult {
    let left = this.parseCallOrScript(stopAt);
    while (this.peek().kind === "slash") {
      this.next();
      const right = this.parseCallOrScript(stopAt);
      const tex = `\\frac{${left.unwrapped}}{${right.unwrapped}}`;
      left = { tex, unwrapped: tex };
    }
    return left;
  }

  /**
   * Tightly adjacent function application binds tighter than `/`, so `sin(x)/x`,
   * `f(x)/g(x)`, `f'(x)/g'(x)`, `log_2(n)/n`, and `sin^2(x)/2` keep their
   * argument inside the numerator or denominator, while space-separated
   * multiplication such as `d/dx (x^2)` or `1/n (x_1 + x_2)` stays outside.
   */
  private parseCallOrScript(stopAt: TokenKind | null): ExprResult {
    const startsWithIdent = this.peek().kind === "ident";
    let expr = this.parseScript(stopAt);
    if (startsWithIdent && this.peek().kind === "lparen" && !this.peek().spaceBefore) {
      const arg = this.parseScript(stopAt);
      const tex = `${expr.tex}${arg.tex}`;
      expr = { tex, unwrapped: tex };
    }
    return expr;
  }

  private parseScriptArg(stopAt: TokenKind | null): ExprResult {
    const tok = this.peek();
    if (tok.kind === "op" && (tok.value === "-" || tok.value === "+")) {
      this.next();
      const after = this.peek();
      const canBindUnary =
        !after.spaceBefore
        && (after.kind === "number"
          || after.kind === "ident"
          || isGroupOpener(after.kind));
      if (!canBindUnary) {
        return { tex: tok.value, unwrapped: tok.value };
      }
      const operand = this.parsePrimary(stopAt);
      // Preserve grouping delimiters on compound operands so `x^-(a+b)` stays
      // `x^{-(a + b)}` rather than dropping parentheses into `x^{-a + b}`.
      const signed = `${tok.value}${operand.tex}`;
      return { tex: signed, unwrapped: signed };
    }
    return this.parsePrimary(stopAt);
  }

  private parseScript(stopAt: TokenKind | null): ExprResult {
    const base = this.parsePrimary(stopAt);
    let baseTex = base.tex;
    while (this.peek().kind === "op" && !this.peek().spaceBefore && /^'+$/.test(this.peek().value)) {
      baseTex += this.next().value;
    }
    let sub: string | null = null;
    let sup: string | null = null;

    while (this.peek().kind === "underscore" || this.peek().kind === "caret") {
      const op = this.next();
      const arg = this.parseScriptArg(stopAt);
      if (op.kind === "underscore") {
        sub = sub === null ? arg.unwrapped : `{${sub}}_{${arg.unwrapped}}`;
      } else {
        sup = sup === null ? arg.unwrapped : `{${sup}}^{${arg.unwrapped}}`;
      }
    }

    if (sub === null && sup === null) {
      return baseTex === base.tex ? base : { tex: baseTex, unwrapped: baseTex };
    }
    let tex = baseTex;
    if (sub !== null) tex += `_{${sub}}`;
    if (sup !== null) tex += `^{${sup}}`;
    return { tex, unwrapped: tex };
  }

  private parsePrimary(stopAt: TokenKind | null): ExprResult {
    if (this.depth > MAX_MATH_NESTING_DEPTH) {
      const skipped = this.next();
      return { tex: skipped.value, unwrapped: skipped.value };
    }
    const tok = this.peek();

    if (tok.kind === "eof" || (stopAt !== null && tok.kind === stopAt)) {
      return { tex: "", unwrapped: "" };
    }

    if (tok.kind === "number") {
      this.next();
      return { tex: tok.value, unwrapped: tok.value };
    }

    if (tok.kind === "text") {
      this.next();
      const tex = `\\text{${escapeLatexText(tok.value)}}`;
      return { tex, unwrapped: tex };
    }

    if (tok.kind === "op") {
      this.next();
      return { tex: tok.value, unwrapped: tok.value };
    }

    // Double bar norm: ||v|| (when closing an open single-bar `|a||b|`, split
    // `||` into two single bars so `|a|` closes and `|b|` opens cleanly).
    if (tok.kind === "dbar") {
      if (stopAt === "dbar") return { tex: "", unwrapped: "" };
      if (stopAt === "bar") {
        this.tokens.splice(
          this.pos,
          1,
          { kind: "bar", value: "|", spaceBefore: tok.spaceBefore },
          { kind: "bar", value: "|", spaceBefore: false },
        );
        return { tex: "", unwrapped: "" };
      }
      this.next();
      const inner = this.parseExpression("dbar");
      if (this.peek().kind === "dbar") {
        this.next();
        const tex = `\\left\\|${inner}\\right\\|`;
        return { tex, unwrapped: tex };
      }
      return { tex: `\\| ${inner}`.trim(), unwrapped: `\\| ${inner}`.trim() };
    }

    // Single bar abs: |x| (only pair if a closing bar exists before a closer/eof)
    if (tok.kind === "bar") {
      if (stopAt === "bar") return { tex: "", unwrapped: "" };
      this.next();
      if (this.hasMatchingBarAhead()) {
        const inner = this.parseExpression("bar");
        if (this.peek().kind === "bar") this.next();
        const tex = `\\left|${inner}\\right|`;
        return { tex, unwrapped: tex };
      }
      return { tex: "\\mid", unwrapped: "\\mid" };
    }

    // Grouped expressions: (...), [...], {...} + matrix detection [[a,b],[c,d]]
    if (isGroupOpener(tok.kind)) {
      return this.parseGroup();
    }

    if (tok.kind === "ident") {
      this.next();
      const word = tok.value;

      if (word === "text") {
        const nextTok = this.peek();
        if (nextTok.kind === "text") {
          this.next();
          const tex = `\\text{${escapeLatexText(nextTok.value)}}`;
          return { tex, unwrapped: tex };
        }
        if (nextTok.kind === "lparen") {
          this.next();
          const parts: string[] = [];
          let parenDepth = 1;
          while (this.peek().kind !== "eof" && parenDepth > 0) {
            const inner = this.next();
            if (inner.kind === "lparen") {
              parenDepth += 1;
              parts.push("(");
            } else if (inner.kind === "rparen") {
              parenDepth -= 1;
              if (parenDepth > 0) parts.push(")");
            } else {
              parts.push(inner.value);
            }
          }
          const tex = `\\text{${escapeLatexText(parts.join(" "))}}`;
          return { tex, unwrapped: tex };
        }
      }

      if (word === "sup" && this.peek().kind === "number" && this.peek().value === "2") {
        this.next();
        return { tex: "\\supset", unwrapped: "\\supset" };
      }

      const binary = Object.hasOwn(BINARY_FUNCS, word) ? BINARY_FUNCS[word] : undefined;
      if (binary) {
        const a = this.parsePrimary(stopAt);
        const b = this.parsePrimary(stopAt);
        const tex = binary(a.unwrapped, b.unwrapped);
        return { tex, unwrapped: tex };
      }

      const unary = Object.hasOwn(UNARY_FUNCS, word) ? UNARY_FUNCS[word] : undefined;
      if (unary) {
        const a = this.parsePrimary(stopAt);
        const tex = unary(a.unwrapped);
        return { tex, unwrapped: tex };
      }

      const symbol = Object.hasOwn(SYMBOLS, word) ? SYMBOLS[word] : undefined;
      if (symbol) {
        return { tex: symbol, unwrapped: symbol };
      }

      // Single letter or plain variable identifier
      return { tex: word, unwrapped: word };
    }

    // Fallback: consume unexpected punctuation so we always make forward progress
    this.next();
    return { tex: tok.value, unwrapped: tok.value };
  }

  private hasMatchingBarAhead(): boolean {
    let nesting = 0;
    for (let i = this.pos; i < this.tokens.length; i += 1) {
      const k = this.tokens[i].kind;
      if (k === "eof") return false;
      if (isGroupOpener(k)) {
        nesting += 1;
      } else if (isGroupCloser(k)) {
        if (nesting === 0) return false;
        nesting -= 1;
      } else if ((k === "bar" || k === "dbar") && nesting === 0) {
        return i > this.pos;
      }
    }
    return false;
  }

  private parseGroup(): ExprResult {
    const open = this.next();
    const closeKind = matchingCloser(open.kind);

    // Check for matrix syntax: [[a, b], [c, d]] or ((a, b), (c, d))
    if (
      (open.kind === "lbrack" || open.kind === "lparen")
      && this.peek().kind === open.kind
      && this.looksLikeMatrix(open.kind, closeKind)
    ) {
      return this.parseMatrix(open.kind, closeKind);
    }

    this.depth += 1;
    const inner = this.parseExpression(closeKind);
    this.depth -= 1;

    const closed = this.peek().kind === closeKind;
    if (closed) this.next();

    // Braces in AsciiMath are invisible grouping (like `{x+1}/2`) unless empty
    if (open.kind === "lbrace") {
      return { tex: `{${inner}}`, unwrapped: inner };
    }

    const left = leftDelim(open.kind);
    const right = closed ? rightDelim(closeKind) : ".";
    const tex = `\\left${left}${inner}\\right${right}`;
    // Parentheses can unwrap cleanly inside frac/scripts (`(a+b)/c` -> `\frac{a+b}{c}`)
    const unwrapped = open.kind === "lparen" && closed ? inner : tex;
    return { tex, unwrapped };
  }

  private looksLikeMatrix(rowOpen: TokenKind, rowClose: TokenKind): boolean {
    let i = this.pos;
    let rows = 0;
    while (i < this.tokens.length) {
      if (this.tokens[i].kind !== rowOpen) return false;
      let depth = 0;
      let foundClose = false;
      for (; i < this.tokens.length; i += 1) {
        const k = this.tokens[i].kind;
        if (k === rowOpen) depth += 1;
        else if (k === rowClose) {
          depth -= 1;
          if (depth === 0) {
            i += 1;
            foundClose = true;
            break;
          }
        }
      }
      if (!foundClose) return false;
      rows += 1;
      if (this.tokens[i]?.kind === "comma") {
        i += 1;
        continue;
      }
      return rows >= 2 && this.tokens[i]?.kind === rowClose;
    }
    return false;
  }

  private parseMatrix(rowOpen: TokenKind, rowClose: TokenKind): ExprResult {
    const env = rowOpen === "lbrack" ? "bmatrix" : "pmatrix";
    const rows: string[] = [];
    this.depth += 1;
    while (this.peek().kind === rowOpen) {
      this.next();
      const cells: string[] = [];
      while (this.peek().kind !== "eof" && this.peek().kind !== rowClose) {
        const cellParts: string[] = [];
        while (
          this.peek().kind !== "eof"
          && this.peek().kind !== rowClose
          && this.peek().kind !== "comma"
        ) {
          cellParts.push(this.parseFraction(rowClose).tex);
        }
        cells.push(cellParts.join(" "));
        if (this.peek().kind === "comma") this.next();
      }
      if (this.peek().kind === rowClose) this.next();
      rows.push(cells.join(" & "));
      if (this.peek().kind === "comma") this.next();
    }
    if (this.peek().kind === rowClose) this.next();
    this.depth -= 1;
    const tex = `\\begin{${env}}${rows.join(" \\\\ ")}\\end{${env}}`;
    return { tex, unwrapped: tex };
  }
}

/** Convert an AsciiMath string to LaTeX in guaranteed linear time. */
export function asciiMathToLatex(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) return "";
  if (trimmed.length > MAX_MATH_INPUT_LENGTH) {
    return trimmed.slice(0, MAX_MATH_INPUT_LENGTH);
  }
  const tokens = tokenize(trimmed);
  const parser = new AsciiMathParser(tokens);
  const result = parser.parseDocument().trim();
  return result.length > MAX_MATH_LATEX_LENGTH
    ? result.slice(0, MAX_MATH_LATEX_LENGTH)
    : result;
}

/**
 * Compile user math input with explicit or auto-detected syntax.
 *
 * When `syntax` is omitted, input containing a LaTeX command (`\foo`) is
 * treated as LaTeX; everything else is compiled as AsciiMath.
 */
export function compileMathInput(input: string, syntax?: MathSyntax): CompiledMath {
  const trimmed = input.trim();
  const boundedInput = trimmed.length > MAX_MATH_INPUT_LENGTH
    ? trimmed.slice(0, MAX_MATH_INPUT_LENGTH)
    : trimmed;
  const resolvedSyntax: MathSyntax = syntax ?? (/\\[A-Za-z]+/.test(trimmed) ? "latex" : "asciimath");
  const latex = resolvedSyntax === "latex"
    ? trimmed.slice(0, MAX_MATH_LATEX_LENGTH)
    : asciiMathToLatex(trimmed);
  return { input: boundedInput, latex, syntax: resolvedSyntax };
}

/**
 * Scan plain text for `$...$` (inline) and `$$...$$` (display) math spans.
 * Escaped `\$` yields a literal `$`. Unclosed `$` stays plain text.
 */
export function parseDelimitedMathSpans(text: string): MathTextSpan[] {
  const spans: MathTextSpan[] = [];
  let textBuf = "";
  let i = 0;
  const n = text.length;

  const flushText = () => {
    if (textBuf.length > 0) {
      spans.push({ type: "text", content: textBuf });
      textBuf = "";
    }
  };

  while (i < n) {
    if (text[i] === "\\" && text[i + 1] === "$") {
      textBuf += "$";
      i += 2;
      continue;
    }

    if (text[i] === "$") {
      const display = text[i + 1] === "$";
      const delimLen = display ? 2 : 1;
      const start = i + delimLen;

      // Single `$` followed immediately by space/digit-currency edge: require non-empty content
      // and for inline `$...$`, disallow leading/trailing spaces or newlines.
      let close = -1;
      for (let j = start; j < n; j += 1) {
        if (text[j] === "\\" && text[j + 1] === "$") {
          j += 1;
          continue;
        }
        if (!display && text[j] === "\n") break;
        if (text[j] === "$") {
          if (display) {
            if (text[j + 1] === "$") {
              close = j;
              break;
            }
          } else {
            close = j;
            break;
          }
        }
      }

      if (close > start) {
        const inner = text.slice(start, close);
        const validInline = display || (inner.trim().length > 0 && !/^\s|\s$/.test(inner));
        if (validInline && inner.trim().length > 0) {
          flushText();
          spans.push({ type: "math", content: inner.trim(), display });
          i = close + delimLen;
          continue;
        }
      }
    }

    textBuf += text[i];
    i += 1;
  }

  flushText();
  return spans;
}
