const T0_LANG = "t0-lang";
export class T0LangEvent extends Event {
  readonly lang: string;

  constructor(lang: string) {
    super(T0_LANG, { bubbles: true, composed: true });
    this.lang = lang;
  }
}

declare global {
  interface GlobalEventHandlersEventMap {
    T0_LANG: T0LangEvent;
  }
}
