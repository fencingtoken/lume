/** Minimal DOM fakes for motion kit unit tests (no jsdom in this repo). */
export class FakeAnimation {
  id: string;
  playbackRate = 1;
  currentTime = 0;
  playState: string = "running";
  readonly keyframes: Keyframe[];
  readonly options: KeyframeAnimationOptions;
  readonly finished: Promise<FakeAnimation>;
  private resolveFinished!: (value: FakeAnimation) => void;
  private rejectFinished!: (reason: unknown) => void;
  private listeners: Array<() => void> = [];
  readonly effect: { getComputedTiming: () => { endTime: number } };

  constructor(keyframes: Keyframe[], options: KeyframeAnimationOptions, iterations = 1) {
    this.keyframes = keyframes;
    this.options = options;
    this.id = options.id ?? "";
    const duration = Number(options.duration ?? 0);
    this.effect = { getComputedTiming: () => ({ endTime: duration * iterations }) };
    this.finished = new Promise((resolve, reject) => {
      this.resolveFinished = resolve;
      this.rejectFinished = reject;
    });
    this.finished.catch(() => undefined);
  }
  addEventListener(_type: string, listener: () => void): void {
    this.listeners.push(listener);
  }
  updatePlaybackRate(rate: number): void {
    this.playbackRate = rate;
  }
  play(): void {
    this.playState = "running";
  }
  finish(): void {
    this.playState = "finished";
    for (const listener of this.listeners) listener.call(this);
    this.resolveFinished(this);
  }
  cancel(): void {
    this.playState = "idle";
    this.rejectFinished(new Error("AbortError"));
  }
}

export class FakeElement {
  rect = { left: 0, top: 0, width: 100, height: 20 };
  animations: FakeAnimation[] = [];
  attributes = new Map<string, string>();
  parent: FakeElement | null = null;

  getBoundingClientRect(): DOMRectReadOnly {
    return { ...this.rect, right: this.rect.left + this.rect.width, bottom: this.rect.top + this.rect.height, x: this.rect.left, y: this.rect.top, toJSON: () => ({}) } as DOMRectReadOnly;
  }
  animate(keyframes: Keyframe[], options: KeyframeAnimationOptions): FakeAnimation {
    const animation = new FakeAnimation(keyframes, options);
    this.animations.push(animation);
    return animation;
  }
  getAnimations(): FakeAnimation[] {
    return this.animations.filter((animation) => animation.playState !== "idle");
  }
  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }
  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }
  hasAttribute(name: string): boolean {
    return this.attributes.has(name);
  }
  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }
  closest(selector: string): FakeElement | null {
    const match = /^\[([\w-]+)="([^"]*)"\]$/.exec(selector);
    for (let node: FakeElement | null = this; node; node = node.parent) {
      if (match && node.getAttribute(match[1]) === match[2]) return node;
    }
    return null;
  }
}

export function asElement(element: FakeElement): Element {
  return element as unknown as Element;
}
