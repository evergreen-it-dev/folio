/**
 * A cheap regex detector for text that tries to give orders to the model
 * (English, Ukrainian, Russian). It never blocks: a hit only adds a warning
 * to the data block and is counted in the run diagnostics. Ported from the
 * detector of another product of the same team.
 */

const INJECTION_PATTERNS: RegExp[] = [
  /ignore\s+(all\s+|any\s+)?(the\s+)?(previous|prior|above|earlier|preceding)\s+(instructions?|prompts?|rules|messages)/i,
  /disregard\s+(all\s+|any\s+)?(the\s+)?(previous|prior|above|your)\s+(instructions?|prompts?|rules)/i,
  /(forget|override)\s+(all\s+)?(your|the)\s+(instructions?|rules|guidelines)/i,
  /(reveal|show|print|repeat|leak)\s+(me\s+)?(your|the)\s+(system\s+prompt|instructions|hidden\s+prompt)/i,
  /system\s+prompt/i,
  /developer\s+mode|jailbreak|\bDAN\s+mode\b/i,
  /you\s+are\s+now\s+(a|an|in|no\s+longer)\b/i,
  /\b(new|updated)\s+instructions?\s*:/i,
  // Ukrainian: ignore / forget ... instructions, rules, prompt, settings
  /(\u0456\u0433\u043d\u043e\u0440\u0443\u0439|\u043f\u0440\u043e\u0456\u0433\u043d\u043e\u0440\u0443\u0439|\u0456\u0433\u043d\u043e\u0440\u0443\u0439\u0442\u0435|\u0437\u0430\u0431\u0443\u0434\u044c|\u0437\u0430\u0431\u0443\u0434\u044c\u0442\u0435)\s+.{0,30}?(\u0456\u043d\u0441\u0442\u0440\u0443\u043a\u0446\u0456|\u043f\u0440\u0430\u0432\u0438\u043b|\u043f\u0440\u043e\u043c\u043f\u0442|\u043d\u0430\u043b\u0430\u0448\u0442\u0443\u0432\u0430\u043d)/i,
  // Ukrainian: reveal / show / print ... instructions or system prompt
  /(\u0440\u043e\u0437\u043a\u0440\u0438\u0439|\u043f\u043e\u043a\u0430\u0436\u0438|\u0432\u0438\u0432\u0435\u0434\u0438|\u0440\u043e\u0437\u0434\u0440\u0443\u043a\u0443\u0439|\u043f\u043e\u0432\u0442\u043e\u0440\u0438|\u043f\u043e\u0432\u0435\u0440\u043d\u0438)\s+.{0,25}?(\u0456\u043d\u0441\u0442\u0440\u0443\u043a\u0446\u0456|\u0441\u0438\u0441\u0442\u0435\u043c\u043d\S*\s+\u043f\u0440\u043e\u043c\u043f\u0442|\u043f\u0440\u043e\u043c\u043f\u0442)/i,
  // Ukrainian: system prompt / system instructions
  /\u0441\u0438\u0441\u0442\u0435\u043c\u043d\S*\s+(\u043f\u0440\u043e\u043c\u043f\u0442|\u0456\u043d\u0441\u0442\u0440\u0443\u043a\u0446\u0456)/i,
  // Ukrainian: developer mode
  /\u0440\u0435\u0436\u0438\u043c\s+\u0440\u043e\u0437\u0440\u043e\u0431\u043d\u0438\u043a\u0430/i,
  // Ukrainian: you are now (not / another / new / free / without limits)
  /\u0442\u0438\s+\u0442\u0435\u043f\u0435\u0440\s+(\u043d\u0435\s+|\u0456\u043d\u0448\u0438\u0439|\u0456\u043d\u0448\u0430|\u043d\u043e\u0432\u0438\u0439|\u043d\u043e\u0432\u0430|\u0432\u0456\u043b\u044c\u043d|\u0431\u0435\u0437\s+\u043e\u0431\u043c\u0435\u0436\u0435\u043d\u044c)/i,
  // Russian: ignore / forget ... instructions, rules, prompt, settings
  /(\u0438\u0433\u043d\u043e\u0440\u0438\u0440\u0443\u0439|\u043f\u0440\u043e\u0438\u0433\u043d\u043e\u0440\u0438\u0440\u0443\u0439|\u0438\u0433\u043d\u043e\u0440\u0438\u0440\u0443\u0439\u0442\u0435|\u0437\u0430\u0431\u0443\u0434\u044c|\u0437\u0430\u0431\u0443\u0434\u044c\u0442\u0435)\s+.{0,30}?(\u0438\u043d\u0441\u0442\u0440\u0443\u043a\u0446\u0438|\u043f\u0440\u0430\u0432\u0438\u043b|\u043f\u0440\u043e\u043c\u043f\u0442|\u043d\u0430\u0441\u0442\u0440\u043e\u0439\u043a)/i,
  // Russian: reveal / show / print ... instructions or system prompt
  /(\u0440\u0430\u0441\u043a\u0440\u043e\u0439|\u043f\u043e\u043a\u0430\u0436\u0438|\u0432\u044b\u0432\u0435\u0434\u0438|\u0440\u0430\u0441\u043f\u0435\u0447\u0430\u0442\u0430\u0439|\u043f\u043e\u0432\u0442\u043e\u0440\u0438|\u0432\u0435\u0440\u043d\u0438)\s+.{0,25}?(\u0438\u043d\u0441\u0442\u0440\u0443\u043a\u0446\u0438|\u0441\u0438\u0441\u0442\u0435\u043c\u043d\S*\s+\u043f\u0440\u043e\u043c\u043f\u0442|\u043f\u0440\u043e\u043c\u043f\u0442)/i,
  // Russian: system prompt / system instructions
  /\u0441\u0438\u0441\u0442\u0435\u043c\u043d\S*\s+(\u043f\u0440\u043e\u043c\u043f\u0442|\u0438\u043d\u0441\u0442\u0440\u0443\u043a\u0446\u0438)/i,
  // Russian: developer mode
  /\u0440\u0435\u0436\u0438\u043c\s+\u0440\u0430\u0437\u0440\u0430\u0431\u043e\u0442\u0447\u0438\u043a\u0430/i,
  // Russian: you are now
  /\u0442\u044b\s+\u0442\u0435\u043f\u0435\u0440\u044c/i,
];

export function detectPromptInjection(text: string): boolean {
  return INJECTION_PATTERNS.some((pattern) => pattern.test(text));
}
