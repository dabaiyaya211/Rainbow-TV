// The visible name of the voice copilot. The owner will pick the official name later: change it HERE
// (and nowhere else). Until then it is the neutral word "语音助手" / "Voice Assistant" (RAI-35).
// The code-level feature id stays `openskydive` (settings section id, storage keys, route targets); it is
// never shown to customers.

export const VOICE_ASSISTANT_NAME = { zh: '语音助手', en: 'Voice Assistant' } as const;

/** Name to show in a sentence or label for the given UI language. */
export function voiceAssistantName(zh: boolean): string {
  return zh ? VOICE_ASSISTANT_NAME.zh : VOICE_ASSISTANT_NAME.en;
}
