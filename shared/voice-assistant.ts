// The visible name of the voice copilot, decided by the owner: RainbowMuse (same in Chinese and English).
// To rename it, change it HERE and nowhere else (RAI-35). The code-level feature id stays `openskydive`
// (settings section id, storage keys, route targets); it is never shown to customers.

export const VOICE_ASSISTANT_NAME = { zh: 'RainbowMuse', en: 'RainbowMuse' } as const;

/** Name to show in a sentence or label for the given UI language. */
export function voiceAssistantName(zh: boolean): string {
  return zh ? VOICE_ASSISTANT_NAME.zh : VOICE_ASSISTANT_NAME.en;
}
