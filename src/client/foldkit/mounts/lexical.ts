// oxlint-disable no-underscore-dangle
import { createEmptyHistoryState, registerHistory } from "@lexical/history";
import {
  $convertFromMarkdownString,
  $convertToMarkdownString,
  BOLD_STAR,
  HIGHLIGHT,
  ITALIC_STAR,
  QUOTE,
  registerMarkdownShortcuts,
  type ElementTransformer,
  type Transformer,
} from "@lexical/markdown";
import { $isQuoteNode, QuoteNode, registerRichText } from "@lexical/rich-text";
import { Effect, Queue, Schema, Stream } from "effect";
import { Mount } from "foldkit";
import * as FoldkitFile from "foldkit/file";
import { m } from "foldkit/message";
import {
  $createParagraphNode,
  $getRoot,
  $getNearestNodeFromDOMNode,
  $getSelection,
  $isRangeSelection,
  $nodesOfType,
  createEditor,
  DecoratorNode,
  HISTORIC_TAG,
  HISTORY_MERGE_TAG,
  TextNode,
  type EditorConfig,
  type LexicalNode,
  type NodeKey,
  type SerializedLexicalNode,
} from "lexical";
import {
  DEFAULT_NOTE_IMAGE_WIDTH,
  IMAGE_BLOCK_PATTERN,
  noteImageBlock,
  parseNoteImageBlock,
} from "../../../shared/notes/images.ts";
import {
  NOTE_IMAGE_REMOVED,
  NOTE_IMAGE_RESIZED,
  NOTE_IMAGE_RETRIED,
  NOTE_IMAGE_TAG,
  registerNoteImageElement,
  type NoteImageStatus,
  type NoteImageWidget,
} from "../../logic/notes/noteImageElement.ts";
import {
  completedNoteHashtagCursor,
  processCompletedNoteHashtags,
} from "../../../shared/notes/tags.ts";
import { ReferenceNode, referenceTransformer } from "../../logic/notes/ReferenceNode.ts";
import { makeLiveSlot } from "../../logic/mountSupport.ts";

export const ChangedNoteDraft = m("ChangedNoteDraft", {
  body: Schema.String,
  /** Images whose upload has not settled. They carry no id to write into the
   *  note, so the draft cannot be posted while any are outstanding. */
  unresolvedImages: Schema.Number,
});

export const ExtractedNoteDraftTags = m("ExtractedNoteDraftTags", {
  tags: Schema.Array(Schema.String),
});

/** An image pasted into the editor, or one whose failed upload the reader asked
 *  to go again. The token ties the upload's outcome back to it. */
export const StartedNoteImageUpload = m("StartedNoteImageUpload", {
  groupRef: Schema.String,
  token: Schema.String,
  file: FoldkitFile.File,
});

/** Sent in line behind the draft's own changes, so posting never misses the last of them. */
export const PressedNotePost = m("PressedNotePost");

export type NoteEditorMessage =
  | typeof PressedNotePost.Type
  | typeof ChangedNoteDraft.Type
  | typeof ExtractedNoteDraftTags.Type
  | typeof StartedNoteImageUpload.Type;

const NoteEditorArgs = {
  initialBody: Schema.String,
  validSeqs: Schema.Array(Schema.Number),
  groupRef: Schema.String,
  imageUrlBase: Schema.String,
  extractHashtags: Schema.Boolean,
};
type NoteEditorArgs = Schema.Schema.Type<Schema.Struct<typeof NoteEditorArgs>>;

/** Typing within this many milliseconds of the last change undoes with it. */
const UNDO_GROUPING_MS = 300;
const IMAGE_URL_BASE_THEME_KEY = "noteImageUrlBase";

type SerializedNoteImageNode = SerializedLexicalNode & { imageId: string; width: number };

const imageSource = (config: EditorConfig, { imageId, previewUrl }: NoteImage): string =>
  previewUrl === "" ? `${config.theme[IMAGE_URL_BASE_THEME_KEY]}/${imageId}` : previewUrl;

interface NoteImage {
  readonly imageId: string;
  readonly width: number;
  readonly status: NoteImageStatus;
  /** A local object URL shown while the bytes are still uploading. */
  readonly previewUrl: string;
  /** Identifies an image across the upload that has not produced an id yet. */
  readonly token: string;
}

/** Renders the `<note-image>` widget: the node holds the facts and writes them
 *  onto the element, and the widget reports back with events. */
class NoteImageNode extends DecoratorNode<null> {
  /** Replaced whole on every change, so the nodes undo keeps never see it. */
  __image: NoteImage;

  static getType(): string {
    return "note-image";
  }

  static clone(node: NoteImageNode): NoteImageNode {
    return new NoteImageNode(node.__image, node.__key);
  }

  static importJSON({ imageId, width }: SerializedNoteImageNode): NoteImageNode {
    return $createNoteImageNode({ imageId, width });
  }

  constructor(image: NoteImage, key?: NodeKey) {
    super(key);
    this.__image = image;
  }

  exportJSON(): SerializedNoteImageNode {
    const { imageId, width } = this.__image;
    return { ...super.exportJSON(), imageId, width };
  }

  createDOM(config: EditorConfig): HTMLElement {
    registerNoteImageElement();
    const element = document.createElement(NOTE_IMAGE_TAG);
    this.#write(element, config);
    return element;
  }

  updateDOM(previous: NoteImageNode, element: HTMLElement, config: EditorConfig): false {
    if (previous.__image !== this.__image) this.#write(element, config);
    // The widget diffs its own properties, so the element is never rebuilt.
    return false;
  }

  #write(element: HTMLElement, config: EditorConfig): void {
    const { width, status } = this.__image;
    // SAFETY: createDOM builds the registered `<note-image>` element.
    (element as NoteImageWidget).view = {
      src: imageSource(config, this.__image),
      width,
      status,
      readOnly: false,
    };
  }

  isInline(): false {
    return false;
  }

  getImage(): NoteImage {
    return this.getLatest().__image;
  }

  setWidth(width: number): void {
    this.getWritable().__image = { ...this.getImage(), width };
  }

  setUpload({ imageId, status, previewUrl }: NoteImageUpload): void {
    const image = this.getImage();
    if (image.status === status && image.imageId === imageId) return;
    this.getWritable().__image = { ...image, imageId, status, previewUrl };
  }
}

function $createNoteImageNode({
  imageId = "",
  width = DEFAULT_NOTE_IMAGE_WIDTH,
  status = "ready",
  previewUrl = "",
  token = "",
}: Partial<NoteImage>): NoteImageNode {
  return new NoteImageNode({ imageId, width, status, previewUrl, token });
}

function $isNoteImageNode(node: LexicalNode | null | undefined): node is NoteImageNode {
  return node instanceof NoteImageNode;
}

const NOTE_IMAGE_TRANSFORMER: ElementTransformer = {
  dependencies: [NoteImageNode],
  // An image that has not finished uploading has no id to write, so it stays
  // out of the markdown until it does.
  export: (node) => {
    if (!$isNoteImageNode(node)) return null;
    const { imageId, width } = node.getImage();
    return imageId === "" ? null : noteImageBlock({ id: imageId, width });
  },
  regExp: IMAGE_BLOCK_PATTERN,
  replace: (parentNode, _children, match) => {
    const image = parseNoteImageBlock(match[0]);
    if (image) parentNode.replace($createNoteImageNode({ imageId: image.id, width: image.width }));
  },
  type: "element",
};

const noteTransformers = (validSeqs: readonly number[]): Transformer[] => [
  NOTE_IMAGE_TRANSFORMER,
  QUOTE,
  HIGHLIGHT,
  BOLD_STAR,
  ITALIC_STAR,
  referenceTransformer(new Set(validSeqs)),
];

function $seedDraft(initialBody: string, transformers: Transformer[]): void {
  $convertFromMarkdownString(initialBody, transformers);
  const root = $getRoot();
  const last = root.getLastChild();
  if (last && $isQuoteNode(last)) {
    const paragraph = $createParagraphNode();
    root.append(paragraph);
    paragraph.select();
  } else {
    root.selectEnd();
  }
}

const pastedImage = (clipboard: DataTransfer | null): File | null => {
  for (const item of clipboard?.items ?? []) {
    const file = item.kind === "file" && item.type.startsWith("image/") ? item.getAsFile() : null;
    if (file) return file;
  }
  return null;
};

/** How an image's upload is going. The editor keeps the file rather than the
 *  Model: a `File` is a handle, and the Model holds none. */
interface NoteImageUpload extends Pick<NoteImage, "status" | "previewUrl" | "imageId"> {
  readonly file: File;
}

const noteImageNodeFor = (target: EventTarget | null): NoteImageNode | null => {
  const node = target instanceof Element ? $getNearestNodeFromDOMNode(target) : null;
  return $isNoteImageNode(node) ? node : null;
};

/** Takes the hashtags the reader has finished typing out of a run of text. */
const $extractHashtags = (node: TextNode): readonly string[] => {
  const text = node.getTextContent();
  const { body, tags } = processCompletedNoteHashtags(text);
  if (tags.length === 0) return tags;
  const selection = $getSelection();
  const holdsCursor = $isRangeSelection(selection) && selection.focus.key === node.getKey();
  const cursor = holdsCursor ? completedNoteHashtagCursor(text) : null;
  node.setTextContent(body);
  if (cursor !== null) node.select(cursor, cursor);
  return tags;
};

const openNoteEditor = (
  { initialBody, validSeqs, groupRef, imageUrlBase, extractHashtags }: NoteEditorArgs,
  element: HTMLElement,
  publish: (message: NoteEditorMessage) => void,
) => {
  const transformers = noteTransformers(validSeqs);
  const editor = createEditor({
    namespace: "note",
    nodes: [QuoteNode, ReferenceNode, NoteImageNode],
    onError: (error) => reportError(error),
    theme: {
      root: "note-editor-input",
      text: { bold: "bc-bold", highlight: "bc-highlight", italic: "bc-italic" },
      quote: "bc-quote",
      [IMAGE_URL_BASE_THEME_KEY]: imageUrlBase,
    },
  });
  const uploads = new Map<string, NoteImageUpload>();

  /** How an upload is going is a fact about the network, not an edit, so
   *  showing it never becomes a step the reader can undo. */
  const showUploads = (): void =>
    editor.update(
      () => {
        for (const node of $nodesOfType(NoteImageNode)) {
          const upload = uploads.get(node.getImage().token);
          if (upload) node.setUpload(upload);
        }
      },
      { tag: HISTORY_MERGE_TAG },
    );

  const setUpload = (token: string, change: Partial<NoteImageUpload>): boolean => {
    const upload = uploads.get(token);
    if (upload === undefined) return false;
    uploads.set(token, { ...upload, ...change });
    showUploads();
    return true;
  };

  registerRichText(editor);
  registerHistory(editor, createEmptyHistoryState(), UNDO_GROUPING_MS);
  registerMarkdownShortcuts(editor, transformers);
  if (extractHashtags) {
    editor.registerNodeTransform(TextNode, (node) => {
      const tags = $extractHashtags(node);
      if (tags.length > 0) publish(ExtractedNoteDraftTags({ tags }));
    });
  }
  editor.registerUpdateListener(({ editorState, dirtyElements, dirtyLeaves, tags }) => {
    // Undo can bring back an image as it was before its upload settled.
    if (tags.has(HISTORIC_TAG)) showUploads();
    if (dirtyElements.size === 0 && dirtyLeaves.size === 0) return;
    publish(
      editorState.read(() =>
        ChangedNoteDraft({
          body: $convertToMarkdownString(transformers).trim(),
          unresolvedImages: $nodesOfType(NoteImageNode).filter(
            (node) => node.getImage().status !== "ready",
          ).length,
        }),
      ),
    );
  });

  element.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || !(event.metaKey || event.ctrlKey)) return;
    // Lexical listens after this, and would break the line.
    event.stopImmediatePropagation();
    event.preventDefault();
    publish(PressedNotePost());
  });
  element.addEventListener("paste", (event) => {
    const file = pastedImage(event.clipboardData);
    if (!file) return;
    // Lexical listens after this, and would insert the raw clipboard payload too.
    event.stopImmediatePropagation();
    event.preventDefault();
    const token = crypto.randomUUID();
    const upload = { status: "uploading", previewUrl: URL.createObjectURL(file) } as const;
    uploads.set(token, { ...upload, file, imageId: "" });
    editor.update(() => {
      const node = $createNoteImageNode({ ...upload, token });
      $getRoot().append(node);
      node.selectNext();
    });
    publish(StartedNoteImageUpload({ groupRef, token, file }));
  });
  element.addEventListener(NOTE_IMAGE_RESIZED, (event) => {
    // SAFETY: the widget declares this event with the new width as its detail.
    const width = (event as CustomEvent<number>).detail;
    editor.update(() => noteImageNodeFor(event.target)?.setWidth(width));
  });
  element.addEventListener(NOTE_IMAGE_REMOVED, (event) => {
    editor.update(() => noteImageNodeFor(event.target)?.remove());
  });
  element.addEventListener(NOTE_IMAGE_RETRIED, (event) => {
    // `editor.read` rather than reading the state directly: resolving a node
    // from its DOM needs the editor active, not just its state.
    const token = editor.read(() => noteImageNodeFor(event.target)?.getImage().token ?? "");
    const file = uploads.get(token)?.file;
    if (file === undefined) return;
    setUpload(token, { status: "uploading" });
    publish(StartedNoteImageUpload({ groupRef, token, file }));
  });

  editor.setRootElement(element);
  element.contentEditable = "true";
  element.role = "textbox";
  element.spellcheck = true;
  editor.update(() => $seedDraft(initialBody, transformers), {
    discrete: true,
    tag: HISTORY_MERGE_TAG,
  });
  editor.focus();

  return {
    focus: (): void => editor.focus(),
    finishUpload: (token: string, imageId: string): void => {
      const previewUrl = uploads.get(token)?.previewUrl;
      if (previewUrl !== undefined) URL.revokeObjectURL(previewUrl);
      if (setUpload(token, { status: "ready", previewUrl: "", imageId })) return;
      // The composer was re-seeded while this was going up, and a seed has no
      // way to write an image that has no id yet.
      editor.update(() => {
        $getRoot().append($createNoteImageNode({ imageId }));
      });
    },
    /** The preview and the file stay, which is what makes a retry possible. */
    failUpload: (token: string): void => void setUpload(token, { status: "failed" }),
    dispose: (): void => {
      editor.setRootElement(null);
      for (const { previewUrl } of uploads.values()) URL.revokeObjectURL(previewUrl);
    },
  };
};

type LiveNoteEditor = ReturnType<typeof openNoteEditor>;

const live = makeLiveSlot<LiveNoteEditor>();

/**
 * Owns one Lexical editor for the lifetime of its element. Editor state stays inside the editor;
 * the Message loop only ever sees the note draft, its images, and its tags.
 */
export const NoteDraftEditor = Mount.defineStream(
  "NoteDraftEditor",
  NoteEditorArgs,
  ChangedNoteDraft,
  ExtractedNoteDraftTags,
  StartedNoteImageUpload,
  PressedNotePost,
)(
  (args) => (element) =>
    Stream.callback<NoteEditorMessage>((queue) =>
      live
        .acquire(
          Effect.sync(() =>
            // SAFETY: the composer mounts this on the `div` it renders.
            openNoteEditor(args, element as HTMLElement, (message) => {
              Queue.offerUnsafe(queue, message);
            }),
          ),
          (editor) => editor.dispose(),
        )
        .pipe(Effect.andThen(Effect.never)),
    ),
);

const onLiveEditor = (use: (editor: LiveNoteEditor) => void) =>
  Effect.sync(() => {
    const editor = live.get();
    if (editor !== null) use(editor);
  });

/** Settles an upload in whichever editor is live, rather than by rebuilding the
 *  composer and losing the reader's undo history and cursor. */
export const noteEditor = {
  finishUpload: (token: string, imageId: string) =>
    onLiveEditor((editor) => editor.finishUpload(token, imageId)),
  failUpload: (token: string) => onLiveEditor((editor) => editor.failUpload(token)),
  focus: onLiveEditor((editor) => editor.focus()),
};
