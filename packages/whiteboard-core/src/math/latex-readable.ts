/**
 * Balanced-brace LaTeX → readable plain-text formatter shared by PDF export
 * and non-DOM surfaces. Replaces fragile regexes so nested braces like
 * `\sqrt{x^{2} + 1}`, `\frac{x^{2}}{3}`, and Greek/operator commands format
 * accurately without leaking raw LaTeX braces.
 */

const COMMAND_MAP: Readonly<Record<string, string>> = {
  times: "×",
  div: "÷",
  pm: "±",
  mp: "∓",
  cdot: "·",
  le: "<=",
  leq: "<=",
  ge: ">=",
  geq: ">=",
  ne: "!=",
  neq: "!=",
  approx: "≈",
  equiv: "≡",
  leftrightarrow: "<->",
  to: "->",
  rightarrow: "->",
  leftarrow: "<-",
  Rightarrow: "=>",
  Leftarrow: "<=",
  Leftrightarrow: "<=>",
  infty: "inf",
  pi: "π",
  alpha: "α",
  beta: "β",
  gamma: "γ",
  delta: "δ",
  epsilon: "ε",
  varepsilon: "ε",
  theta: "θ",
  lambda: "λ",
  mu: "μ",
  sigma: "σ",
  tau: "τ",
  phi: "φ",
  varphi: "φ",
  omega: "ω",
  Delta: "Δ",
  Sigma: "Σ",
  Omega: "Ω",
  Pi: "Π",
  Theta: "Θ",
  Lambda: "Λ",
  Gamma: "Γ",
  sin: "sin",
  cos: "cos",
  tan: "tan",
  csc: "csc",
  sec: "sec",
  cot: "cot",
  arcsin: "arcsin",
  arccos: "arccos",
  arctan: "arctan",
  sinh: "sinh",
  cosh: "cosh",
  tanh: "tanh",
  log: "log",
  ln: "ln",
  exp: "exp",
  lim: "lim",
  sum: "∑",
  prod: "∏",
  int: "∫",
  partial: "∂",
  nabla: "∇",
  forall: "∀",
  exists: "∃",
  in: "∈",
  notin: "∉",
  subset: "⊂",
  subseteq: "⊆",
  cup: "∪",
  cap: "∩",
  angle: "∠",
  perp: "⊥",
  parallel: "∥",
  degree: "°",
  circ: "°",
  quad: " ",
  qquad: "  ",
};

const IGNORED_COMMANDS = new Set(["left", "right", "displaystyle", "textstyle", "scriptstyle", "limits", "nolimits"]);
const UNWRAP_COMMANDS = new Set(["text", "mathrm", "mathbf", "mathit", "mathsf", "mathtt", "mathbb", "mathcal", "operatorname"]);

function readBalancedGroup(src: string, start: number, openCh: string, closeCh: string): { content: string; next: number } | null {
  if (src[start] !== openCh) return null;
  let depth = 0;
  for (let i = start; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === "\\" && i + 1 < src.length) {
      i += 1;
      continue;
    }
    if (ch === openCh) depth += 1;
    else if (ch === closeCh) {
      depth -= 1;
      if (depth === 0) {
        return { content: src.slice(start + 1, i), next: i + 1 };
      }
    }
  }
  return { content: src.slice(start + 1), next: src.length };
}

function skipSpaces(src: string, start: number): number {
  let i = start;
  while (i < src.length && /\s/.test(src[i])) i += 1;
  return i;
}

function readArg(src: string, start: number): { content: string; next: number } {
  const i = skipSpaces(src, start);
  if (i >= src.length) return { content: "", next: i };
  if (src[i] === "{") {
    return readBalancedGroup(src, i, "{", "}") ?? { content: "", next: src.length };
  }
  if (src[i] === "\\") {
    let j = i + 1;
    while (j < src.length && /[A-Za-z]/.test(src[j])) j += 1;
    if (j === i + 1 && j < src.length) j += 1;
    return { content: src.slice(i, j), next: j };
  }
  return { content: src[i], next: i + 1 };
}

export function formatReadableLatex(latex: string): string {
  let out = "";
  let i = 0;
  const n = latex.length;

  while (i < n) {
    const ch = latex[i];

    if (ch === "\\") {
      if (i + 1 >= n) break;
      const nextCh = latex[i + 1];
      if (!/[A-Za-z]/.test(nextCh)) {
        // Escaped punctuation/spacing commands like `\,`, `\;`, `\{`, `\}`, `\%`, `\$`, `\\`
        if (nextCh === "," || nextCh === ";" || nextCh === ":" || nextCh === " ") out += " ";
        else if (nextCh === "!") { /* negative thin space */ }
        else if (nextCh === "\\") out += "\n";
        else out += nextCh;
        i += 2;
        continue;
      }

      let j = i + 1;
      while (j < n && /[A-Za-z]/.test(latex[j])) j += 1;
      const cmd = latex.slice(i + 1, j);
      i = j;

      if (IGNORED_COMMANDS.has(cmd)) {
        continue;
      }

      if (cmd === "frac" || cmd === "dfrac" || cmd === "tfrac") {
        const num = readArg(latex, i);
        const den = readArg(latex, num.next);
        i = den.next;
        out += `(${formatReadableLatex(num.content).trim()})/(${formatReadableLatex(den.content).trim()})`;
        continue;
      }

      if (cmd === "sqrt") {
        const optPos = skipSpaces(latex, i);
        let rootDegree: string | null = null;
        if (latex[optPos] === "[") {
          const opt = readBalancedGroup(latex, optPos, "[", "]");
          if (opt) {
            rootDegree = formatReadableLatex(opt.content).trim();
            i = opt.next;
          }
        }
        const radicand = readArg(latex, i);
        i = radicand.next;
        const inner = formatReadableLatex(radicand.content).trim();
        out += rootDegree ? `root(${rootDegree})(${inner})` : `sqrt(${inner})`;
        continue;
      }

      if (UNWRAP_COMMANDS.has(cmd)) {
        const arg = readArg(latex, i);
        i = arg.next;
        out += cmd === "text" ? arg.content : formatReadableLatex(arg.content);
        continue;
      }

      const mapped = COMMAND_MAP[cmd];
      if (mapped !== undefined) {
        out += mapped;
      } else {
        // Preserve unrecognized LaTeX commands (e.g. `\pmod{5}`, `\cdots`) verbatim
        // along with any immediately following `{...}` argument so they aren't garbled.
        out += `\\${cmd}`;
        if (latex[i] === "{") {
          const arg = readBalancedGroup(latex, i, "{", "}");
          if (arg) {
            out += `{${formatReadableLatex(arg.content)}}`;
            i = arg.next;
          }
        }
      }
      continue;
    }

    if (ch === "^" || ch === "_") {
      const arg = readArg(latex, i + 1);
      i = arg.next;
      const formatted = formatReadableLatex(arg.content).trim();
      out += ch + (formatted.length > 1 && !/^-?[A-Za-z0-9]+$/.test(formatted) ? `(${formatted})` : formatted);
      continue;
    }

    if (ch === "{") {
      const group = readBalancedGroup(latex, i, "{", "}");
      if (group) {
        out += formatReadableLatex(group.content);
        i = group.next;
        continue;
      }
    }

    out += ch;
    i += 1;
  }

  return out.replace(/[ \t]{2,}/g, " ").trim();
}
