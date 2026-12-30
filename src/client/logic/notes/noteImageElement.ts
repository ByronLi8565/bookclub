import { clampNoteImageWidth, DEFAULT_NOTE_IMAGE_WIDTH } from "../../../shared/notes/images.ts";
import { SessionImageSlot } from "../net/sessionImage.ts";

export const NOTE_IMAGE_TAG = "note-image";

export const NOTE_IMAGE_RESIZED = "image-resized";
export const NOTE_IMAGE_REMOVED = "image-removed";
export const NOTE_IMAGE_RETRIED = "image-retried";

export type NoteImageStatus = "uploading" | "failed" | "ready";

const WIDTH_KEY_STEP = 5;

interface NoteImageView {
  readonly src: string;
  readonly width: number;
  readonly status: NoteImageStatus;
  /** A posted note shows the picture only; the chrome belongs to editing. */
  readonly readOnly: boolean;
}

/** The widget's contract: what it shows is replaced whole. */
export interface NoteImageWidget extends HTMLElement {
  view: NoteImageView;
}

/**
 * One picture with a remove button, a resize handle, and the state of its
 * upload. Defined lazily: `HTMLElement` does not exist in the Worker or in a
 * Node test, and this module is imported by both.
 */
const defineNoteImageElement = (): CustomElementConstructor =>
  class NoteImageElement extends HTMLElement {
    #view: NoteImageView = {
      src: "",
      width: DEFAULT_NOTE_IMAGE_WIDTH,
      status: "ready",
      readOnly: false,
    };
    #drag: { startX: number; startWidth: number; trackWidth: number } | null = null;
    #built = false;

    #picture = document.createElement("img");
    #slot = new SessionImageSlot(this.#picture);
    #caption = document.createElement("figcaption");
    #captionText = document.createElement("span");
    #retry = document.createElement("button");
    #size = document.createElement("span");
    #remove = document.createElement("button");
    #resize = document.createElement("button");

    get view(): NoteImageView {
      return this.#view;
    }
    set view(view: NoteImageView) {
      this.#view = view;
      this.#render();
    }

    connectedCallback(): void {
      this.#build();
      this.#render();
    }

    #build(): void {
      if (this.#built) return;
      this.#built = true;
      // The editor treats the widget as one atomic thing rather than as text.
      this.setAttribute("contenteditable", "false");
      // A custom element is inline by default, which would leave the absolutely
      // positioned chrome measuring against an ancestor instead of the picture.
      this.style.display = "block";

      this.#picture.alt = "";

      this.#remove.type = "button";
      this.#remove.className = "note-editor-image-remove";
      this.#remove.textContent = "X";
      this.#remove.title = "Remove image";
      this.#remove.setAttribute("aria-label", "Remove image");
      this.#remove.addEventListener("click", (event) => {
        event.preventDefault();
        this.#emit(NOTE_IMAGE_REMOVED);
      });

      this.#resize.type = "button";
      this.#resize.className = "note-editor-image-resize";
      this.#resize.setAttribute("aria-label", "Resize image");
      this.#resize.addEventListener("pointerdown", (event) => this.#startDrag(event));
      this.#resize.addEventListener("pointermove", (event) => this.#moveDrag(event));
      this.#resize.addEventListener("pointerup", (event) => this.#endDrag(event));
      this.#resize.addEventListener("pointercancel", () => this.#cancelDrag());
      this.#resize.addEventListener("keydown", (event) => this.#resizeByKey(event));

      this.#size.className = "note-editor-image-size";

      this.#retry.type = "button";
      this.#retry.textContent = "Retry";
      this.#retry.addEventListener("click", (event) => {
        event.preventDefault();
        this.#emit(NOTE_IMAGE_RETRIED);
      });
      // `appendChild` rather than `append`: the Worker runtime's HTMLRewriter
      // `Element` shares the name with a different signature, and this module is
      // typechecked against both lib sets.
      this.#caption.appendChild(this.#captionText);
      this.#caption.appendChild(this.#retry);
      for (const child of [this.#remove, this.#picture, this.#caption, this.#size, this.#resize]) {
        this.appendChild(child);
      }
    }

    #render(): void {
      if (!this.#built) return;
      const { src, width, status, readOnly } = this.#view;
      this.className = `note-editor-image note-editor-image--${status}`;
      this.style.width = `${width}%`;

      this.#slot.show(src);
      this.#remove.hidden = readOnly;
      this.#resize.hidden = readOnly;
      this.#caption.hidden = readOnly || status === "ready";
      this.#captionText.textContent =
        status === "uploading" ? "uploading image..." : "upload failed";
      this.#retry.hidden = status !== "failed";

      this.#size.hidden = readOnly || this.#drag === null;
      this.#size.textContent = `${width}%`;
      this.#resize.title = `Resize image (${width}%)`;
    }

    #startDrag(event: PointerEvent): void {
      event.preventDefault();
      event.stopPropagation();
      // Capture keeps the drag alive past the handle's own bounds where the
      // browser supports it; without it the drag still tracks over the handle.
      this.#resize.setPointerCapture?.(event.pointerId);
      this.#drag = {
        startX: event.clientX,
        startWidth: this.#view.width,
        trackWidth: this.parentElement?.clientWidth || 1,
      };
      this.#render();
    }

    /** The width follows the pointer, which is shown but not yet reported. */
    #moveDrag(event: PointerEvent): void {
      if (this.#drag === null) return;
      const { startX, startWidth, trackWidth } = this.#drag;
      this.#showWidth(startWidth + ((event.clientX - startX) / trackWidth) * 100);
    }

    #endDrag(event: PointerEvent): void {
      if (this.#drag === null) return;
      this.#drag = null;
      event.preventDefault();
      this.#commitWidth(this.#view.width);
    }

    #cancelDrag(): void {
      const width = this.#drag?.startWidth ?? this.#view.width;
      this.#drag = null;
      this.#showWidth(width);
    }

    #resizeByKey(event: KeyboardEvent): void {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      event.preventDefault();
      this.#commitWidth(
        this.#view.width + (event.key === "ArrowRight" ? WIDTH_KEY_STEP : -WIDTH_KEY_STEP),
      );
    }

    #showWidth(width: number): void {
      this.view = { ...this.#view, width: clampNoteImageWidth(width) };
    }

    #commitWidth(width: number): void {
      this.#showWidth(width);
      this.#emit(NOTE_IMAGE_RESIZED, this.#view.width);
    }

    #emit(name: string, width?: number): void {
      this.dispatchEvent(new CustomEvent(name, { detail: width, bubbles: true }));
    }
  };

export function registerNoteImageElement(): void {
  if (globalThis.customElements?.get(NOTE_IMAGE_TAG) === undefined) {
    globalThis.customElements?.define(NOTE_IMAGE_TAG, defineNoteImageElement());
  }
}
