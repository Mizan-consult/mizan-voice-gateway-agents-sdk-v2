// Ordered, bounded buffer for final caller transcripts that arrive while the
// agent is still answering the previous turn. Deepgram keeps emitting finals
// during model generation; dropping them lost the caller's last words.
export interface PendingFinalTranscript {
  text: string;
  language: 'ar' | 'en';
}

export class FinalTranscriptQueue {
  private items: PendingFinalTranscript[] = [];

  constructor(private readonly max = 4) {}

  // Returns false when the transcript was empty or an immediate duplicate.
  push(text: string, language: 'ar' | 'en'): boolean {
    const trimmed = text.trim();
    if (!trimmed) return false;
    const last = this.items[this.items.length - 1];
    if (last && last.text === trimmed && last.language === language) return false;
    // Keep the newest speech: a bounded queue must never grow with the call.
    if (this.items.length >= this.max) this.items.shift();
    this.items.push({text: trimmed, language});
    return true;
  }

  shift(): PendingFinalTranscript | undefined {
    return this.items.shift();
  }

  drain(): PendingFinalTranscript[] {
    const items = this.items;
    this.items = [];
    return items;
  }

  clear(): void {
    this.items = [];
  }

  get size(): number {
    return this.items.length;
  }
}
