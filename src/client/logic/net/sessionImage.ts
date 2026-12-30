import { apiFetch, isNative } from "./api.ts";

/** One author's avatar sits beside every note they wrote, so slots share a
 *  path's download, which lasts as long as the app is open. */
const objectUrls = new Map<string, Promise<string>>();

const download = async (path: string): Promise<string> => {
  const response = await apiFetch(path);
  if (!response.ok) throw new Error(`http_${response.status}`);
  return URL.createObjectURL(await response.blob());
};

const objectUrlOf = (path: string): Promise<string> => {
  const url = objectUrls.get(path) ?? download(path);
  objectUrls.set(path, url);
  // Dropped so the next slot to want this path asks again.
  url.catch(() => objectUrls.delete(path));
  return url;
};

/**
 * Shows images only a signed-in reader may see in one `<img>`. On the web the
 * browser loads the path itself, with the session cookie. A native page has
 * neither the Worker's origin nor a cookie, and an `<img>` cannot send the
 * bearer token, so the bytes are fetched and shown through an object URL.
 */
export class SessionImageSlot {
  #src = "";

  constructor(private readonly picture: HTMLImageElement) {}

  show(src: string): void {
    if (src === this.#src) return;
    this.#src = src;
    // A `blob:` preview of a picture still being uploaded is already on this device.
    if (!isNative || !src.startsWith("/")) {
      this.picture.src = src;
      return;
    }
    objectUrlOf(src).then(
      (url) => {
        if (this.#src === src) this.picture.src = url;
      },
      () => {
        if (this.#src === src) this.picture.removeAttribute("src");
      },
    );
  }
}

export const SESSION_IMAGE_TAG = "session-image";

interface SessionImageView {
  readonly src: string;
  readonly alt: string;
  readonly className: string;
}

/** The element a native view renders in place of an `<img>` whose bytes need the session. */
const defineSessionImageElement = (): CustomElementConstructor =>
  class SessionImageElement extends HTMLElement {
    #picture = document.createElement("img");
    #slot = new SessionImageSlot(this.#picture);
    #view: SessionImageView = { src: "", alt: "", className: "" };

    get view(): SessionImageView {
      return this.#view;
    }
    set view(view: SessionImageView) {
      this.#view = view;
      this.#picture.alt = view.alt;
      this.#picture.className = view.className;
      this.#slot.show(view.src);
    }

    connectedCallback(): void {
      // The stylesheets lay out the picture, so its wrapper must not take part.
      this.style.display = "contents";
      this.appendChild(this.#picture);
    }
  };

export function registerSessionImageElement(): void {
  if (globalThis.customElements?.get(SESSION_IMAGE_TAG) === undefined) {
    globalThis.customElements?.define(SESSION_IMAGE_TAG, defineSessionImageElement());
  }
}
