/**
 * A JavaScript pattern read with the `i` flag, written as one that needs
 * no flag to match the same strings.
 *
 * Other engines fold case otherwise. Without the `u` flag, JavaScript
 * takes two characters as one when their upper cases are one code unit
 * and the same, except that a character outside ASCII is never one with a
 * character of ASCII (ECMA-262, Canonicalize): `ſ` is not `s`, the Kelvin
 * sign is not `k`, `é` is `É`. Rust's `(?i)` and Python's `re.IGNORECASE`
 * take `ſ` for `s`; Python's with `re.ASCII` does not take `é` for `É`.
 * Spelled out, each character that has others is a class of all of them,
 * and each class holds what is one with any of its members.
 *
 * A backreference compares what it matched without regard to case, which
 * no rewrite of the pattern expresses: such a pattern has no rewrite.
 *
 * No import: the extraction subprocess imports it by URL.
 *
 * @module
 */

/** The code unit JavaScript compares a code unit by, under `i`. */
function canonical(unit: number): number {
  const upper = String.fromCharCode(unit).toUpperCase();
  if (upper.length !== 1) return unit;
  const folded = upper.charCodeAt(0);
  return unit >= 128 && folded < 128 ? unit : folded;
}

let classes: Map<number, readonly number[]> | undefined;

/** The code units one with a code unit under `i`, itself included. */
function sameAs(unit: number): readonly number[] {
  if (classes === undefined) {
    const byCanonical = new Map<number, number[]>();
    for (let each = 0; each <= 0xffff; each++) {
      const key = canonical(each);
      const members = byCanonical.get(key);
      if (members === undefined) byCanonical.set(key, [each]);
      else members.push(each);
    }
    classes = new Map();
    for (const members of byCanonical.values()) {
      if (members.length > 1) {
        for (const member of members) classes.set(member, members);
      }
    }
  }
  return classes.get(unit) ?? [unit];
}

/** A code unit as a pattern writes it, in a class or out of one. */
function unitText(unit: number): string {
  const text = String.fromCharCode(unit);
  return /^[A-Za-z0-9]$/.test(text)
    ? text
    : `\\u${unit.toString(16).toUpperCase().padStart(4, "0")}`;
}

/** Code units as the members of a class, consecutive ones as ranges. */
function rangesText(units: ReadonlySet<number>): string {
  const sorted = [...units].sort((a, b) => a - b);
  let text = "";
  for (let start = 0; start < sorted.length;) {
    let end = start;
    while (end + 1 < sorted.length && sorted[end + 1] === sorted[end]! + 1) {
      end++;
    }
    text += unitText(sorted[start]!);
    if (end > start) {
      text += `${end > start + 1 ? "-" : ""}${unitText(sorted[end]!)}`;
    }
    start = end + 1;
  }
  return text;
}

/** The escapes that stand for a set closed under case: kept as written. */
const SET_ESCAPES = "dDwWsS";
/** Escapes of a control character, which has no case. */
const CONTROLS: Readonly<Record<string, number>> = {
  t: 9,
  n: 10,
  v: 11,
  f: 12,
  r: 13,
};

/** An escape read at `source[at]`, the character after the backslash. */
type Escape =
  | { readonly kind: "unit"; readonly unit: number; readonly end: number }
  | { readonly kind: "kept"; readonly text: string; readonly end: number }
  | { readonly kind: "backreference" };

function escapeAt(
  source: string,
  at: number,
  inClass: boolean,
  named: boolean,
): Escape {
  const letter = source[at];
  if (letter === undefined) return { kind: "backreference" };
  if (SET_ESCAPES.includes(letter)) {
    return { kind: "kept", text: `\\${letter}`, end: at + 1 };
  }
  if (letter === "b" || letter === "B") {
    // In a class, \b is a backspace; out of one, a boundary.
    return inClass && letter === "b"
      ? { kind: "unit", unit: 8, end: at + 1 }
      : { kind: "kept", text: `\\${letter}`, end: at + 1 };
  }
  const control = Object.hasOwn(CONTROLS, letter)
    ? CONTROLS[letter]
    : undefined;
  if (control !== undefined) {
    return { kind: "unit", unit: control, end: at + 1 };
  }
  if (
    /[1-9]/.test(letter) ||
    (letter === "0" && /[0-9]/.test(source[at + 1] ?? ""))
  ) {
    // A backreference, or a legacy octal escape: not rewritten.
    return { kind: "backreference" };
  }
  if (letter === "0") return { kind: "unit", unit: 0, end: at + 1 };
  if (letter === "k" && named) return { kind: "backreference" };
  const hex = (length: number) => {
    const digits = source.slice(at + 1, at + 1 + length);
    return digits.length === length && /^[0-9A-Fa-f]+$/.test(digits)
      ? parseInt(digits, 16)
      : undefined;
  };
  if (letter === "x" && hex(2) !== undefined) {
    return { kind: "unit", unit: hex(2)!, end: at + 3 };
  }
  if (letter === "u" && hex(4) !== undefined) {
    return { kind: "unit", unit: hex(4)!, end: at + 5 };
  }
  if (letter === "c") {
    const control = source[at + 1] ?? "";
    // Without a letter after it, \c is a backslash and a c.
    return /[A-Za-z]/.test(control)
      ? { kind: "unit", unit: control.charCodeAt(0) % 32, end: at + 2 }
      : { kind: "backreference" };
  }
  // Any other character stands for itself.
  return { kind: "unit", unit: letter.charCodeAt(0), end: at + 1 };
}

/**
 * The pattern without `i` that matches what `source` matches with it, or
 * `undefined` when it has a backreference.
 *
 * @param source A pattern JavaScript reads without the `u` and `v` flags.
 */
export function caseless(source: string): string | undefined {
  const named = /\(\?<(?![=!])/.test(source);
  let out = "";
  let at = 0;
  while (at < source.length) {
    const char = source[at];
    if (char === "\\") {
      const escape = escapeAt(source, at + 1, false, named);
      if (escape.kind === "backreference") return undefined;
      out += escape.kind === "kept"
        ? escape.text
        : sameAs(escape.unit).length > 1
        ? `[${rangesText(new Set(sameAs(escape.unit)))}]`
        : source.slice(at, escape.end);
      at = escape.end;
      continue;
    }
    if (char === "(" && source.startsWith("(?<", at)) {
      // The name of a group is no text to match.
      const name = /^\(\?<[^=!][^>]*>/.exec(source.slice(at));
      if (name !== null) {
        out += name[0];
        at += name[0].length;
        continue;
      }
    }
    if (char === "[") {
      const read = classAt(source, at, named);
      if (read === undefined) return undefined;
      out += read.text;
      at = read.end;
      continue;
    }
    const unit = source.charCodeAt(at);
    out += sameAs(unit).length > 1
      ? `[${rangesText(new Set(sameAs(unit)))}]`
      : char;
    at++;
  }
  return out;
}

/** A class at `source[start]`, with what is one with its members. */
function classAt(
  source: string,
  start: number,
  named: boolean,
): { readonly text: string; readonly end: number } | undefined {
  let at = start + 1;
  const negated = source[at] === "^";
  if (negated) at++;
  const units = new Set<number>();
  const kept: string[] = [];
  /** The single code unit at `at`, or a set escape; advances `at`. */
  const atom = (): number | string | undefined => {
    if (source[at] === "\\") {
      const escape = escapeAt(source, at + 1, true, named);
      if (escape.kind === "backreference") return undefined;
      at = escape.end;
      return escape.kind === "kept" ? escape.text : escape.unit;
    }
    return source.charCodeAt(at++);
  };
  while (at < source.length && source[at] !== "]") {
    const from = atom();
    if (from === undefined) return undefined;
    if (
      typeof from === "number" && source[at] === "-" &&
      at + 1 < source.length && source[at + 1] !== "]"
    ) {
      at++;
      const to = atom();
      if (to === undefined) return undefined;
      if (typeof to === "number") {
        for (let unit = from; unit <= to; unit++) units.add(unit);
        continue;
      }
      // A range to a set escape is the three of them (Annex B).
      units.add(from);
      units.add("-".charCodeAt(0));
      kept.push(to);
      continue;
    }
    if (typeof from === "string") kept.push(from);
    else units.add(from);
  }
  if (at >= source.length) return undefined;
  const end = at + 1;
  const closed = new Set(units);
  for (const unit of units) {
    for (const same of sameAs(unit)) closed.add(same);
  }
  if (closed.size === units.size) {
    return { text: source.slice(start, end), end };
  }
  return {
    text: `[${negated ? "^" : ""}${kept.join("")}${rangesText(closed)}]`,
    end,
  };
}

/**
 * A pattern and its flags as a runtime receives them: with `i`, the
 * pattern is rewritten (`caseless()`) and the flag dropped.
 */
export function withoutCase(
  source: string,
  flags: string,
): { readonly source: string; readonly flags: string } {
  if (!flags.includes("i")) return { source, flags };
  const rewritten = caseless(source);
  if (rewritten === undefined) {
    throw new Error(
      `The pattern /${source}/${flags} has a backreference under the i flag, which the check program marks unportable`,
    );
  }
  return { source: rewritten, flags: flags.replace("i", "") };
}
