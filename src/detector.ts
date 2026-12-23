import type { Category, CompiledPattern, DetectOptions, MatchResult, Mode } from "./types.js";
import { SEVERITY_ORDER } from "./types.js";
import { Dictionary } from "./dictionary/index.js";
import { compilePatterns, REGEX_TIMEOUT_MS } from "./patterns.js";
import { getFuzzyMatcher } from "./fuzzy.js";

export class Detector {
  /** Static cache: shares compiled patterns across instances with identical dictionaries. */
  private static patternCache = new Map<string, CompiledPattern[]>();

  private dictionary: Dictionary;
  private _patterns: CompiledPattern[] | null = null;
  private cacheKey: string | null;
  private normalizedWordSet: Set<string>;
  private normalizedWordToRoot: Map<string, string>;
  private normalizeFn: (text: string) => string;
  private safeNormalizeFn: (text: string) => string;
  private locale: string;
  private charClasses: Record<string, string>;

  constructor(
    dictionary: Dictionary,
    normalizeFn: (text: string) => string,
    safeNormalizeFn: (text: string) => string,
    locale: string,
    charClasses: Record<string, string>,
    cacheKey?: string | null,
  ) {
    this.dictionary = dictionary;
    this.normalizeFn = normalizeFn;
    this.safeNormalizeFn = safeNormalizeFn;
    this.locale = locale;
    this.charClasses = charClasses;
    this.cacheKey = cacheKey ?? null;
    this.normalizedWordSet = new Set<string>();
    this.normalizedWordToRoot = new Map<string, string>();
    this.buildNormalizedLookup();
  }

  private ensureCompiled(): CompiledPattern[] {
    if (this._patterns === null) {
      if (this.cacheKey) {
        const cached = Detector.patternCache.get(this.cacheKey);
        if (cached) {
          this._patterns = cached;
          return this._patterns;
        }
      }
      this._patterns = compilePatterns(
        this.dictionary.getEntries(),
        this.dictionary.getSuffixes(),
        this.charClasses,
        this.normalizeFn,
      );
      if (this.cacheKey) {
        Detector.patternCache.set(this.cacheKey, this._patterns);
      }
    }
    return this._patterns;
  }

  compile(): void {
    this.ensureCompiled();
  }

  recompile(): void {
    this.cacheKey = null;
    this._patterns = compilePatterns(
      this.dictionary.getEntries(),
      this.dictionary.getSuffixes(),
      this.charClasses,
      this.normalizeFn,
    );
    this.buildNormalizedLookup();
  }

  private buildNormalizedLookup(): void {
    this.normalizedWordSet.clear();
    this.normalizedWordToRoot.clear();
    for (const word of this.dictionary.getAllWords()) {
      const n = this.normalizeFn(word);
      this.normalizedWordSet.add(n);
      this.normalizedWordToRoot.set(n, word);
    }
  }

  private tokenizeWithOffsets(text: string): Array<{ word: string; start: number }> {
    const tokens: Array<{ word: string; start: number }> = [];
    const regex = /\S+/g;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(text)) !== null) {
      tokens.push({ word: match[0], start: match.index });
    }
    return tokens;
  }

  getPatterns(): Map<string, RegExp> {
    const map = new Map<string, RegExp>();
    for (const p of this.ensureCompiled()) {
      map.set(p.root, p.regex);
    }
    return map;
  }

  detect(text: string, options?: DetectOptions): MatchResult[] {
    const mode: Mode = options?.mode ?? "balanced";
    const results: MatchResult[] = [];
    const whitelist = this.dictionary.getWhitelist();

    if (mode === "strict") {
      this.detectStrict(text, whitelist, results);
    } else {
      this.detectPattern(text, whitelist, results, options);
    }

    if (mode === "loose" || options?.enableFuzzy) {
      const threshold = options?.fuzzyThreshold ?? 0.8;
      const algorithm = options?.fuzzyAlgorithm ?? "levenshtein";
      this.detectFuzzy(text, whitelist, results, threshold, algorithm);
    }

    return this.deduplicateResults(
      this.applyStrictnessFilters(results, options),
    );
  }

  private applyStrictnessFilters(
    results: MatchResult[],
    options?: DetectOptions,
  ): MatchResult[] {
    const minSev = options?.minSeverity;
    const exCats = options?.excludeCategories;
    if (!minSev && (!exCats || exCats.length === 0)) return results;
    return results.filter((r) => {
      if (minSev && SEVERITY_ORDER[r.severity] < SEVERITY_ORDER[minSev]) return false;
      if (exCats && r.category && exCats.includes(r.category)) return false;
      return true;
    });
  }

  private detectStrict(
    text: string,
    whitelist: Set<string>,
    results: MatchResult[],
  ): void {
    const tokens = this.tokenizeWithOffsets(text);
    for (const token of tokens) {
      const normWord = this.normalizeFn(token.word);
      if (normWord.length === 0) {
        continue;
      }

      if (whitelist.has(normWord) || whitelist.has(this.bareWord(token.word))) {
        continue;
      }

      if (this.normalizedWordSet.has(normWord)) {
        const dictWord = this.normalizedWordToRoot.get(normWord)!;
        const entry = this.dictionary.findRootForWord(dictWord);
        if (entry) {
          results.push({
            word: token.word,
            root: entry.root,
            index: token.start,
            severity: entry.severity,
            category: entry.category as Category | undefined,
            method: "exact",
          });
        }
      }
    }
  }

  private detectPattern(
    text: string,
    whitelist: Set<string>,
    results: MatchResult[],
    options?: DetectOptions,
  ): void {
    const activeNormFn = options?.disableLeetDecode
      ? this.safeNormalizeFn
      : this.normalizeFn;

    // First pass: locale-lowered text ensures İ→i (Turkish) and similar
    // locale-specific mappings happen before regex matching, avoiding
    // platform-specific V8/ICU case-folding differences.
    const lowerText = text.toLocaleLowerCase(this.locale);
    this.runPatterns(lowerText, text, whitelist, results, lowerText !== text, options);

    // Second pass on normalized text only if normalization changed something
    // beyond simple lowercasing (leet, numExpand, punctuation removal, etc.)
    const normalizedText = activeNormFn(text);
    if (normalizedText !== lowerText && normalizedText.length > 0) {
      this.runPatterns(normalizedText, text, whitelist, results, true, options);
    }

    // Third pass: decompound CamelCase boundaries (FuckYou → Fuck You,
    // SHITlord → SHIT lord). Skipped when disableCompound is set.
    if (!options?.disableCompound) {
      const decompound = text
        .replace(/([a-z])([A-Z])/g, "$1 $2")
        .replace(/([A-Z]{2,})([a-z])/g, "$1 $2");
      if (decompound !== text) {
        const decompoundNorm = activeNormFn(decompound);
        if (decompoundNorm !== normalizedText && decompoundNorm !== lowerText) {
          this.runPatterns(decompoundNorm, text, whitelist, results, true, options);
        }
      }
    }
  }

  private runPatterns(
    searchText: string,
    originalText: string,
    whitelist: Set<string>,
    results: MatchResult[],
    isNormalized: boolean,
    options?: DetectOptions,
  ): void {
    const existingIndices = new Set(results.map((r) => r.index));
    const patterns = this.ensureCompiled();
    const minSev = options?.minSeverity;
    const exCats = options?.excludeCategories;

    for (const pattern of patterns) {
      // Pattern-level skip: don't even run regex if this pattern will be filtered
      if (minSev && SEVERITY_ORDER[pattern.severity] < SEVERITY_ORDER[minSev]) continue;
      if (exCats && pattern.category && exCats.includes(pattern.category)) continue;

      const patternStart = Date.now();
      pattern.regex.lastIndex = 0;
      let match: RegExpExecArray | null;

      while ((match = pattern.regex.exec(searchText)) !== null) {
        const matchedText = match[0];
        const matchIndex = match.index;

        // Whitelist check: un-normalized form (preserves ı/i distinction)
        if (whitelist.has(matchedText)) continue;
        const normalizedMatch = this.normalizeFn(matchedText);
        if (whitelist.has(normalizedMatch)) continue;

        const surrounding = this.getSurroundingWord(searchText, matchIndex, matchedText.length);
        if (whitelist.has(surrounding)) continue;
        const normalizedSurrounding = this.normalizeFn(surrounding);
        if (whitelist.has(normalizedSurrounding)) continue;

        if (isNormalized) {
          // Map normalized match position back to original text word
          const mapped = this.mapNormalizedToOriginal(originalText, matchIndex, matchedText);
          // Check original word against whitelist (handles ı→i folding cases)
          if (mapped && whitelist.has(this.bareWord(mapped.word))) continue;
          // Reject matches where the original word ends with only digits
          // (e.g. "siktir123" — leet normalization turns "123" into "iie"
          // which suffix matching then catches as grammatical endings)
          if (mapped && /\d+$/.test(mapped.word) && /^[^\d]+\d+$/.test(mapped.word)) continue;
          if (mapped && !existingIndices.has(mapped.index)) {
            results.push({
              word: mapped.word,
              root: pattern.root,
              index: mapped.index,
              severity: pattern.severity,
              category: pattern.category,
              method: "pattern",
            });
            existingIndices.add(mapped.index);
          }
        } else {
          if (!existingIndices.has(matchIndex)) {
            results.push({
              word: matchedText,
              root: pattern.root,
              index: matchIndex,
              severity: pattern.severity,
              category: pattern.category,
              method: "pattern",
            });
            existingIndices.add(matchIndex);
          }
        }

        if (matchedText.length === 0) {
          pattern.regex.lastIndex++;
        }

        // Timeout check: process current match first, then stop looking for more
        if (Date.now() - patternStart > REGEX_TIMEOUT_MS) break;
      }
    }
  }

  private mapNormalizedToOriginal(
    originalText: string,
    normIndex: number,
    _normMatch: string,
  ): { word: string; index: number } | null {
    // Build a char-by-char mapping from normalized to original text
    // by normalizing word-by-word
    const origWords = originalText.split(/(\s+)/);
    let normOffset = 0;
    let origOffset = 0;

    for (const segment of origWords) {
      if (/^\s+$/.test(segment)) {
        normOffset += 1; // normalized collapses whitespace to single space
        origOffset += segment.length;
        continue;
      }

      const normWord = this.normalizeFn(segment);
      const normEnd = normOffset + normWord.length;

      // Check if the normalized match overlaps with this word's normalized range
      if (normIndex >= normOffset && normIndex < normEnd) {
        return { word: segment, index: origOffset };
      }

      normOffset = normEnd;
      origOffset += segment.length;
    }

    return null;
  }

  private detectFuzzy(
    text: string,
    whitelist: Set<string>,
    existingResults: MatchResult[],
    threshold: number,
    algorithm: "levenshtein" | "dice",
  ): void {
    const tokens = this.tokenizeWithOffsets(text);
    const matcher = getFuzzyMatcher(algorithm);
    const existingIndices = new Set(existingResults.map((r) => r.index));
    const startTime = Date.now();

    for (const token of tokens) {
      if (Date.now() - startTime > REGEX_TIMEOUT_MS) break;

      const word = this.normalizeFn(token.word);

      if (word.length < 3 || whitelist.has(word) || whitelist.has(this.bareWord(token.word))) {
        continue;
      }

      for (const normDict of this.normalizedWordSet) {
        if (normDict.length < 3) continue;

        const similarity = matcher(word, normDict);
        if (similarity >= threshold) {
          if (!existingIndices.has(token.start)) {
            const dictWord = this.normalizedWordToRoot.get(normDict)!;
            const entry = this.dictionary.findRootForWord(dictWord);
            if (entry) {
              existingResults.push({
                word: token.word,
                root: entry.root,
                index: token.start,
                severity: entry.severity,
                category: entry.category as Category | undefined,
                method: "fuzzy",
              });
              existingIndices.add(token.start);
            }
          }
          break;
        }
      }
    }
  }

  /**
   * Lowercases with locale rules (I→ı in Turkish) and drops the punctuation around the word.
   * Digits, $ and @ stay: they can stand for letters.
   */
  private bareWord(word: string): string {
    return word.toLocaleLowerCase(this.locale).match(/[\p{L}\p{N}$@](?:.*[\p{L}\p{N}$@])?/su)?.[0] ?? "";
  }

  private getSurroundingWord(text: string, index: number, length: number): string {
    let start = index;
    let end = index + length;

    while (start > 0 && /[a-zA-ZÀ-ɏ]/.test(text[start - 1])) start--;
    while (end < text.length && /[a-zA-ZÀ-ɏ]/.test(text[end])) end++;

    return text.slice(start, end);
  }

  private deduplicateResults(results: MatchResult[]): MatchResult[] {
    const seen = new Map<number, MatchResult>();
    for (const result of results) {
      const existing = seen.get(result.index);
      if (!existing || result.word.length > existing.word.length) {
        seen.set(result.index, result);
      }
    }
    return [...seen.values()].sort((a, b) => a.index - b.index);
  }
}
