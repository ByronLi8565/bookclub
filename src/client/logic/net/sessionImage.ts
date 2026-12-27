import { apiFetch, isNative } from "./api.ts";

interface HeldImage {
  readonly url: Promise<string>;
  holders: number;
}

/** One author's avatar sits beside every note they wrote, so slots share a path's download. */
const heldImages = new Map<string, HeldImage>();

const download = async (path: string): Promise<string> => {
  const response = await apiFetch(path);
  if (!response.ok) throw new Error(`http_${response.status}`);
  return URL.createObjectURL(await response.blob());
};

const hold = (path: string): HeldImage => {
  const held = heldImages.get(path) ?? { url: download(path), holders: 0 };
  held.holders += 1;
  heldImages.set(path, held);
  return held;
};

const release = async (path: string, held: HeldImage): Promise<void> => {
  held.holders -= 1;
  // Moving an element within the page disconnects and reconnects it in one task.
  await Promise.resolve();
  if (held.holders > 0 || heldImages.get(path) !== held) return;
  heldImages.delete(path);
  await held.url.then(URL.revokeObjectURL, () => {});
};

/**
 * Shows images only a signed-in reader may see in one `<img>`. On the web the
 * browser loads the path itself, with the session cookie. A native page has
 * neither the Worker's origin nor a cookie, and an `<img>` cannot send the
 * bearer token, so the bytes are fetched and shown through an object URL that
 * lives as long as some slot shows it.
 */
export class SessionImageSlot {
  #picture: HTMLImageElement;
  #src = "";
  #release = (): void => {};

  constructor(picture: HTMLImageElement) {
    this.#picture = picture;
  }

  show(src: string): void {
    if (src === this.#src) return;
    this.clear();
    this.#src = src;
    // A `blob:` preview of a picture still being uploaded is already on this device.
    if (!isNative || !src.startsWith("/")) {
      this.#display(src);
      return;
    }
    const held = hold(src);
    let wanted = true;
    this.#release = () => {
      wanted = false;
      void release(src, held);
    };
    held.url.then(
      (url) => {
        if (wanted) this.#display(url);
      },
      () => {
        if (wanted) this.#picture.removeAttribute("src");
        // Dropped so the next slot to want this path asks again.
        if (heldImages.get(src) === held) heldImages.delete(src);
      },
    );
  }

  clear(): void {
    this.#release();
    this.#release = () => {};
    this.#src = "";
  }

  #display(url: string): void {
    if (this.#picture.getAttribute("src") !== url) this.#picture.src = url;
  }
}

export const SESSION_IMAGE_TAG = "session-image";

/** The element a native view renders in place of an `<img>` whose bytes need the session. */
const defineSessionImageElement = (): CustomElementConstructor =>
  class SessionImageElement extends HTMLElement {
    #picture = document.createElement("img");
    #slot = new SessionImageSlot(this.#picture);
    #src = "";

    get src(): string {
      return this.#src;
    }
    set src(value: string) {
      this.#src = value;
      if (this.isConnected) this.#slot.show(value);
    }

    get alt(): string {
      return this.#picture.alt;
    }
    set alt(value: string) {
      this.#picture.alt = value;
    }

    get imageClass(): string {
      return this.#picture.className;
    }
    set imageClass(value: string) {
      this.#picture.className = value;
    }

    connectedCallback(): void {
      // The stylesheets lay out the picture, so its wrapper must not take part.
      this.style.display = "contents";
      this.appendChild(this.#picture);
      this.#slot.show(this.#src);
    }

    disconnectedCallback(): void {
      this.#slot.clear();
    }
  };

export function registerSessionImageElement(): void {
  if (globalThis.customElements?.get(SESSION_IMAGE_TAG) === undefined) {
    globalThis.customElements?.define(SESSION_IMAGE_TAG, defineSessionImageElement());
  }
}
