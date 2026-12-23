import { describe, it, expect } from "vitest";
import { Terlik } from "../src/index.js";
import type { Mode } from "../src/types.js";

/**
 * A match found in the lowercased or normalized text has to be reported at its
 * place in the original text: the right word is masked, and its neighbours stay.
 */
const SAMPLES: Record<string, { profane: string[]; innocent: string[] }> = {
  tr: { profane: ["SİKTİR", "s1kt1r", "$1kt1r"], innocent: ["sıkıntı", "ambulans", "tamam"] },
  en: { profane: ["FUCK", "sh1t", "$hit"], innocent: ["class", "grape", "okay"] },
  es: { profane: ["MIERDA", "m1erda", "mi3rd@"], innocent: ["pollo", "computadora", "bueno"] },
  de: { profane: ["SCHEISSE", "sche1sse", "$cheisse"], innocent: ["schwanger", "geschichte", "gut"] },
};

const LAYOUTS: Record<string, (w: string, p: string) => [string, string]> = {
  "plain sentence": (w) => [`${w} `, ` ${w}`],
  "leading whitespace": (w) => [`  ${w} `, ` ${w}`],
  "leading newline and tab": (w) => [`\n\t${w}  `, `  ${w}\n`],
  "punctuation before the match": (w) => [`${w}... ${w}!!! - `, ` ${w}.`],
  "punctuation inside earlier words": (w) => [`a.b.c d-e-f ${w}, `, ` ${w}`],
  "a lone zero-width character": (w) => [`\u200b ${w} `, ` ${w}`],
  "camel case before the match": (w) => [`iPhone YouTube ${w} `, ` ${w}`],
};

describe("match position in the original text", () => {
  for (const [language, { profane, innocent }] of Object.entries(SAMPLES)) {
    for (const mode of ["balanced", "loose"] as Mode[]) {
      const terlik = new Terlik({ language, mode });

      it.each(Object.keys(LAYOUTS))(`${language}/${mode}: %s`, (layout) => {
        for (const p of profane) {
          for (const w of innocent) {
            const [before, after] = LAYOUTS[layout](w, p);
            const text = before + p + after;
            const found = terlik.getMatches(text).map((m) => [m.word, m.index]);
            expect(found, text).toEqual([[p, before.length]]);
            expect(terlik.clean(text)).toBe(before + "*".repeat(p.length) + after);
          }
        }
      });
    }
  }

  it("maps a camel case match behind other camel case words", () => {
    const terlik = new Terlik({ language: "en" });
    expect(terlik.clean("  iPhone YouTube FuckYou class")).toBe("  iPhone YouTube ******* class");
  });

  it("keeps Turkish whitelist words typed in capitals without İ", () => {
    const terlik = new Terlik({ language: "tr" });
    expect(terlik.clean("PISLIKÇI oruspu PISLIKÇI")).toBe("PISLIKÇI ****** PISLIKÇI");
  });

  it("maps matches when leet decoding is off", () => {
    const terlik = new Terlik({ language: "tr", disableLeetDecode: true });
    expect(terlik.clean("  a2b 100 tamam... s.i.k.t.i.r git")).toBe("  a2b 100 tamam... *********** git");
  });
});
