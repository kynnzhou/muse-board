import type { AccountKey } from "./types";

type Routing = {
  replies: Record<string, string | null>;
  targets: Record<string, AccountKey[]>;
  channels: Record<string, string[]>;
  templates: Record<string, string>;
};

type Draft<File> = {
  version: number; key: string; text: string; files: File[];
  replyToId: string | null; targets: AccountKey[]; channels: string[]; templateId: string;
};

export class SendDrafts<File> {
  private sequence = 0;
  private pending = new Map<string, number>();
  private saved = new Map<string, Draft<File>[]>();
  private text: Record<string, string>;
  private files: Record<string, File[]>;
  private routing?: Routing;

  constructor(text: Record<string, string>, files: Record<string, File[]>, routing?: Routing) {
    this.text = text;
    this.files = files;
    this.routing = routing;
  }

  private read(key: string): Draft<File> {
    return { key, version: ++this.sequence, text: this.text[key] ?? "", files: this.files[key] ?? [],
      replyToId: this.routing?.replies[key] ?? null, targets: this.routing?.targets[key] ?? [],
      channels: this.routing?.channels[key] ?? [], templateId: this.routing?.templates[key] ?? "" };
  }

  private write(key: string, draft?: Draft<File>) {
    this.text[key] = draft?.text ?? "";
    this.files[key] = draft?.files ?? [];
    if (this.routing) {
      this.routing.replies[key] = draft?.replyToId ?? null;
      this.routing.targets[key] = draft?.targets ?? [];
      this.routing.channels[key] = draft?.channels ?? [];
      this.routing.templates[key] = draft?.templateId ?? "";
    }
  }

  private occupied(d: Draft<File>) {
    return d.text || d.files.length || d.replyToId || d.targets.length || d.channels.length || d.templateId;
  }

  take(key: string) {
    const draft = this.read(key);
    this.pending.set(key, draft.version);
    this.write(key);
    return draft;
  }

  settle(draft: Draft<File>, success: boolean, reading = false) {
    const { key, version } = draft;
    if (this.pending.get(key) !== version) return;
    this.pending.delete(key);
    if (success) return;
    if (reading || this.occupied(this.read(key))) {
      this.saved.set(key, [draft, ...this.recoverable(key)]);
    } else this.write(key, draft);
  }

  recoverable(key: string) { return this.saved.get(key) ?? []; }

  recover(key: string, version: number) {
    const list = this.recoverable(key);
    const draft = list.find(d => d.version === version);
    if (!draft || this.pending.has(key)) return;
    const current = this.read(key);
    const rest = list.filter(d => d !== draft);
    if (this.occupied(current)) rest.push(current);
    this.saved.set(key, rest);
    this.write(key, draft);
  }
}
