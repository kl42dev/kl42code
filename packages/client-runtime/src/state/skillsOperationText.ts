export function cleanDisplayText(text: string, maxChars: number) {
  return Array.from(
    text
      .replace(/[\p{Cc}\u2028\u2029\u202A-\u202E\u2066-\u2069]/gu, "")
      .replace(/\s+/gu, " ")
      .trim(),
  )
    .slice(0, maxChars)
    .join("");
}
