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
  $getNodeByKey,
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
  type EditorState,
  type LexicalEditor,
  type LexicalNode,
  type NodeKey,
  type SerializedLexicalNode,
} from "lexical";
import {
  clampNoteImageWidth,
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
import { createReferenceTransformer } from "../../logic/notes/referenceTransformer.ts";
import { ReferenceNode } from "../../logic/notes/ReferenceNode.ts";
import { failureMessage, makeLiveSlot } from "../../logic/mountSupport.ts";

export const ChangedNoteDraft = m("ChangedNoteDraft", {
  groupRef: Schema.String,
  /** Images in the document whose upload has not settled. A draft cannot be
   *  posted while any are outstanding, because they carry no id to write. */
  unresolvedImages: Schema.Number,
  body: Schema.String,
});

export const ExtractedNoteDraftTags = m("ExtractedNoteDraftTags", {
  tags: Schema.Array(Schema.String),
});

export const FailedNoteEditor = m("FailedNoteEditor", { message: Schema.String });

/**
 * The paste *fact*, not the upload. A Mount cannot perform the upload itself —
 * its factory has no requirement channel and no way to reach a Command — so it
 * reports the pasted file and `update` dispatches the upload.
 */
export const PastedNoteImage = m("PastedNoteImage", {
  groupRef: Schema.String,
  file: FoldkitFile.File,
});

/** The reader asked a failed upload to go again. The file never entered the
 *  Model: the editor kept it against the token it is retrying. */
export const RetriedNoteImage = m("RetriedNoteImage", {
  groupRef: Schema.String,
  token: Schema.String,
  file: FoldkitFile.File,
});

export type NoteEditorMessage =
  | typeof ChangedNoteDraft.Type
  | typeof ExtractedNoteDraftTags.Type
  | typeof FailedNoteEditor.Type
  | typeof PastedNoteImage.Type
  | typeof RetriedNoteImage.Type;

const NoteEditorArgs = {
  initialBody: Schema.String,
  validSeqs: Schema.Array(Schema.Number),
  groupRef: Schema.String,
  imageUrlBase: Schema.String,
  extractHashtags: Schema.Boolean,
};
type NoteEditorArgs = Schema.Schema.Type<Schema.Struct<typeof NoteEditorArgs>>;

export const NOTE_EDITOR_INPUT_CLASS = "note-editor-input";
const HASHTAG_UPDATE_TAG = "note-hashtag";
/** Typing within this many milliseconds of the last change undoes with it. */
const UNDO_GROUPING_MS = 300;
const IMAGE_URL_BASE_THEME_KEY = "noteImageUrlBase";

type SerializedNoteImageNode = SerializedLexicalNode & { imageId: string; width: number };

const imageSource = (config: EditorConfig, imageId: string, previewUrl: string): string => {
  if (previewUrl !== "") return previewUrl;
  const base = config.theme[IMAGE_URL_BASE_THEME_KEY];
  return typeof base === "string" && base !== "" && imageId !== "" ? `${base}/${imageId}` : "";
};

/**
 * Renders the `<note-image>` widget rather than a framework decorator: the node
 * owns the document facts (which image, how wide, how its upload is going) and
 * writes them onto the element as properties, while the widget owns its own
 * interactive chrome and reports back with events the Mount listens for.
 */
class NoteImageNode extends DecoratorNode<null> {
  __imageId: string;
  __width: number;
  __status: NoteImageStatus;
  /** A local object URL shown while the bytes are still uploading. */
  __previewUrl: string;
  /** Identifies an image across the upload that has not produced an id yet. */
  __token: string;

  static getType(): string {
    return "note-image";
  }

  static clone(node: NoteImageNode): NoteImageNode {
    return new NoteImageNode(
      node.__imageId,
      node.__width,
      node.__status,
      node.__previewUrl,
      node.__token,
      node.__key,
    );
  }

  static importJSON(serialized: SerializedNoteImageNode): NoteImageNode {
    return $createNoteImageNode({
      imageId: serialized.imageId,
      width: serialized.width ?? DEFAULT_NOTE_IMAGE_WIDTH,
    });
  }

  constructor(
    imageId: string,
    width: number,
    status: NoteImageStatus,
    previewUrl: string,
    token: string,
    key?: NodeKey,
  ) {
    super(key);
    this.__imageId = imageId;
    this.__width = width;
    this.__status = status;
    this.__previewUrl = previewUrl;
    this.__token = token;
  }

  exportJSON(): SerializedNoteImageNode {
    return { ...super.exportJSON(), imageId: this.__imageId, width: this.__width };
  }

  createDOM(config: EditorConfig): HTMLElement {
    registerNoteImageElement();
    const element = document.createElement(NOTE_IMAGE_TAG);
    this.#write(element, config);
    return element;
  }

  updateDOM(previous: NoteImageNode, element: HTMLElement, config: EditorConfig): false {
    if (
      previous.__imageId !== this.__imageId ||
      previous.__width !== this.__width ||
      previous.__status !== this.__status ||
      previous.__previewUrl !== this.__previewUrl
    ) {
      this.#write(element, config);
    }
    // The widget diffs its own properties, so the element is never rebuilt.
    return false;
  }

  #write(element: HTMLElement, config: EditorConfig): void {
    // SAFETY: createDOM builds the registered `<note-image>` element, whose
    // properties are the widget's declared contract.
    const widget = element as NoteImageWidget;
    widget.imageId = this.__imageId;
    widget.src = imageSource(config, this.__imageId, this.__previewUrl);
    widget.width = this.__width;
    widget.status = this.__status;
  }

  decorate(): null {
    return null;
  }

  isInline(): false {
    return false;
  }

  getImageId(): string {
    return this.getLatest().__imageId;
  }

  getWidth(): number {
    return this.getLatest().__width;
  }

  getStatus(): NoteImageStatus {
    return this.getLatest().__status;
  }

  getToken(): string {
    return this.getLatest().__token;
  }

  setWidth(width: number): void {
    this.getWritable().__width = clampNoteImageWidth(width);
  }

  setUpload({ imageId, status, previewUrl }: NoteImageUpload): void {
    if (this.getStatus() === status && this.getImageId() === imageId) return;
    const writable = this.getWritable();
    writable.__imageId = imageId;
    writable.__status = status;
    writable.__previewUrl = previewUrl;
  }
}

function $createNoteImageNode({
  imageId = "",
  width,
  status = "ready",
  previewUrl = "",
  token = "",
}: {
  imageId?: string;
  width: number;
  status?: NoteImageStatus;
  previewUrl?: string;
  token?: string;
}): NoteImageNode {
  return new NoteImageNode(imageId, clampNoteImageWidth(width), status, previewUrl, token);
}

function $isNoteImageNode(node: LexicalNode | null | undefined): node is NoteImageNode {
  return node instanceof NoteImageNode;
}

const NOTE_IMAGE_TRANSFORMER: ElementTransformer = {
  dependencies: [NoteImageNode],
  // An image that has not finished uploading has no id to write, so it stays
  // out of the markdown until it does.
  export: (node) =>
    $isNoteImageNode(node) && node.getImageId() !== ""
      ? noteImageBlock({ id: node.getImageId(), width: node.getWidth() })
      : null,
  regExp: IMAGE_BLOCK_PATTERN,
  replace: (parentNode, _children, match) => {
    const image = parseNoteImageBlock(match[0]);
    if (image) parentNode.replace($createNoteImageNode({ imageId: image.id, width: image.width }));
  },
  type: "element",
};

const noteTransformers = (validSeqs: readonly number[]): Transformer[] => {
  const seqs = new Set(validSeqs);
  return [
    NOTE_IMAGE_TRANSFORMER,
    QUOTE,
    HIGHLIGHT,
    BOLD_STAR,
    ITALIC_STAR,
    createReferenceTransformer(() => seqs),
  ];
};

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

type Publish = (message: NoteEditorMessage) => void;

const registerDraftPublisher = (
  editor: LexicalEditor,
  transformers: Transformer[],
  groupRef: string,
  publish: Publish,
): (() => void) => {
  let published: string | null = null;
  return editor.registerUpdateListener(({ editorState }: { editorState: EditorState }) => {
    const { body, unresolvedImages } = editorState.read(() => ({
      body: $convertToMarkdownString(transformers).trim(),
      unresolvedImages: $nodesOfType(NoteImageNode).filter((node) => node.getStatus() !== "ready")
        .length,
    }));
    const signature = `${unresolvedImages}:${body}`;
    if (signature === published) return;
    published = signature;
    publish(ChangedNoteDraft({ groupRef, body, unresolvedImages }));
  });
};

const registerHashtagExtraction = (editor: LexicalEditor, publish: Publish): (() => void) =>
  editor.registerUpdateListener(({ editorState, tags }) => {
    if (tags.has(HASHTAG_UPDATE_TAG)) return;
    const replacements = editorState.read(() => {
      const selection = $getSelection();
      const focusKey = $isRangeSelection(selection) ? selection.focus.key : null;
      return $nodesOfType(TextNode)
        .map((node) => {
          const text = node.getTextContent();
          return {
            key: node.getKey(),
            cursor: node.getKey() === focusKey ? completedNoteHashtagCursor(text) : null,
            ...processCompletedNoteHashtags(text),
          };
        })
        .filter((replacement) => replacement.tags.length > 0);
    });
    if (replacements.length === 0) return;
    editor.update(
      () => {
        for (const replacement of replacements) {
          const node = $getNodeByKey(replacement.key);
          if (node instanceof TextNode) {
            node.setTextContent(replacement.body);
            if (replacement.cursor !== null) node.select(replacement.cursor, replacement.cursor);
          }
        }
      },
      // Undo must not stop on the text that still has its hashtag, which would
      // only be extracted again.
      { discrete: true, tag: [HASHTAG_UPDATE_TAG, HISTORY_MERGE_TAG] },
    );
    publish(
      ExtractedNoteDraftTags({ tags: replacements.flatMap((replacement) => replacement.tags) }),
    );
  });

const pastedImage = (clipboard: DataTransfer | null): File | null => {
  const items = [...(clipboard?.items ?? [])];
  for (const item of items) {
    if (item.kind !== "file" || !item.type.startsWith("image/")) continue;
    const file = item.getAsFile();
    if (file) return file;
  }
  return null;
};

const registerImagePaste = (element: Element, groupRef: string, publish: Publish): (() => void) => {
  const onPaste = (event: Event): void => {
    // SAFETY: this listener is registered only for "paste", which always
    // dispatches a ClipboardEvent.
    const file = pastedImage((event as ClipboardEvent).clipboardData);
    if (!file) return;
    // Lexical would otherwise drop the raw clipboard payload into the document.
    event.preventDefault();
    publish(PastedNoteImage({ groupRef, file }));
  };
  element.addEventListener("paste", onPaste);
  return () => element.removeEventListener("paste", onPaste);
};

/** An image pasted into this editor and how its upload is going. The editor
 *  keeps the file rather than the Model: a `File` is a handle, and the Model
 *  holds none. */
interface NoteImageUpload {
  readonly file: File;
  readonly status: NoteImageStatus;
  readonly previewUrl: string;
  readonly imageId: string;
}

type NoteImageUploads = Map<string, NoteImageUpload>;

/** How an upload is going is a fact about the network, not an edit, so showing
 *  it never becomes a step the reader can undo. */
const showUploads = (editor: LexicalEditor, uploads: NoteImageUploads): void => {
  editor.update(
    () => {
      for (const node of $nodesOfType(NoteImageNode)) {
        const upload = uploads.get(node.getToken());
        if (upload) node.setUpload(upload);
      }
    },
    { tag: HISTORY_MERGE_TAG },
  );
};

/** Undo can bring back an image as it was before its upload settled. */
const registerRestoredUploads = (editor: LexicalEditor, uploads: NoteImageUploads): (() => void) =>
  editor.registerUpdateListener(({ tags }) => {
    if (tags.has(HISTORIC_TAG)) showUploads(editor, uploads);
  });

const noteImageNodeFor = (target: EventTarget | null): NoteImageNode | null => {
  const element = target instanceof Element ? target.closest(NOTE_IMAGE_TAG) : null;
  if (element === null) return null;
  const node = $getNearestNodeFromDOMNode(element);
  return $isNoteImageNode(node) ? node : null;
};

/**
 * The widget's chrome reaches the application here. Resizing and removing are
 * edits to the document the editor already owns, so they are applied to the
 * node and reach the Model through the draft publisher, exactly like typing.
 * Retrying is a domain fact — it needs an upload — so it becomes a Message.
 */
const registerNoteImageActions = (
  element: Element,
  editor: LexicalEditor,
  groupRef: string,
  uploads: NoteImageUploads,
  publish: Publish,
): (() => void) => {
  const onResized = (event: Event) => {
    // SAFETY: the widget declares this event with a width in its detail.
    const { width } = (event as CustomEvent<{ width: number }>).detail;
    editor.update(() => {
      noteImageNodeFor(event.target)?.setWidth(width);
    });
  };
  const onRemoved = (event: Event) => {
    editor.update(() => {
      noteImageNodeFor(event.target)?.remove();
    });
  };
  const onRetried = (event: Event) => {
    // `editor.read` rather than reading the state directly: resolving a node
    // from its DOM needs the editor active, not just its state.
    const token = editor.read(() => noteImageNodeFor(event.target)?.getToken() ?? "");
    const upload = uploads.get(token);
    if (upload === undefined) return;
    uploads.set(token, { ...upload, status: "uploading" });
    showUploads(editor, uploads);
    publish(RetriedNoteImage({ groupRef, token, file: upload.file }));
  };

  element.addEventListener(NOTE_IMAGE_RESIZED, onResized);
  element.addEventListener(NOTE_IMAGE_REMOVED, onRemoved);
  element.addEventListener(NOTE_IMAGE_RETRIED, onRetried);
  return () => {
    element.removeEventListener(NOTE_IMAGE_RESIZED, onResized);
    element.removeEventListener(NOTE_IMAGE_REMOVED, onRemoved);
    element.removeEventListener(NOTE_IMAGE_RETRIED, onRetried);
  };
};

const EDITABLE_ATTRIBUTES: readonly (readonly [string, string])[] = [
  ["contenteditable", "true"],
  ["role", "textbox"],
  ["spellcheck", "true"],
];

const claimEditableElement = (element: Element): void => {
  element.classList.add(NOTE_EDITOR_INPUT_CLASS);
  for (const [name, value] of EDITABLE_ATTRIBUTES) element.setAttribute(name, value);
};

const releaseEditableElement = (element: Element): void => {
  for (const [name] of EDITABLE_ATTRIBUTES) element.removeAttribute(name);
  element.classList.remove(NOTE_EDITOR_INPUT_CLASS);
};

interface NoteEditorHandle {
  readonly editor: LexicalEditor;
  readonly uploads: NoteImageUploads;
  readonly start: () => void;
  readonly dispose: () => void;
}

/**
 * Everything the release needs is created here and nowhere else, so the handle the runtime
 * registers for teardown always owns every listener and DOM change this Mount made.
 */
const createNoteEditorHandle = (
  args: NoteEditorArgs,
  element: Element,
  publish: Publish,
): NoteEditorHandle => {
  const transformers = noteTransformers(args.validSeqs);
  const editor = createEditor({
    namespace: "note",
    nodes: [QuoteNode, ReferenceNode, NoteImageNode],
    onError: (error: Error) => publish(FailedNoteEditor({ message: error.message })),
    theme: {
      text: { bold: "bc-bold", highlight: "bc-highlight", italic: "bc-italic" },
      quote: "bc-quote",
      [IMAGE_URL_BASE_THEME_KEY]: args.imageUrlBase,
    },
  });
  const uploads: NoteImageUploads = new Map();
  const teardown = [
    registerRichText(editor),
    registerHistory(editor, createEmptyHistoryState(), UNDO_GROUPING_MS),
    registerRestoredUploads(editor, uploads),
    registerMarkdownShortcuts(editor, transformers),
    registerDraftPublisher(editor, transformers, args.groupRef, publish),
    registerImagePaste(element, args.groupRef, publish),
    registerNoteImageActions(element, editor, args.groupRef, uploads, publish),
    ...(args.extractHashtags ? [registerHashtagExtraction(editor, publish)] : []),
    () => editor.setRootElement(null),
    () => releaseEditableElement(element),
  ];
  return {
    editor,
    uploads,
    start: () => {
      if (!(element instanceof HTMLElement)) {
        throw new TypeError("the note editor requires an HTML element root");
      }
      editor.setRootElement(element);
      // Lexical normalizes its root on attachment, so apply the ContentEditable contract after it.
      claimEditableElement(element);
      editor.update(() => $seedDraft(args.initialBody, transformers), {
        discrete: true,
        tag: HISTORY_MERGE_TAG,
      });
    },
    dispose: () => {
      for (const release of teardown.toReversed()) release();
      for (const { previewUrl } of uploads.values()) {
        if (previewUrl !== "") URL.revokeObjectURL(previewUrl);
      }
      uploads.clear();
    },
  };
};

/**
 * Owns one Lexical editor for the lifetime of its element. Editor state stays inside the editor;
 * the Message loop only ever sees the note draft, its images, and its tags.
 */
const NoteDraftEditorMount = Mount.defineStream(
  "NoteDraftEditor",
  NoteEditorArgs,
  ChangedNoteDraft,
  ExtractedNoteDraftTags,
  FailedNoteEditor,
  PastedNoteImage,
  RetriedNoteImage,
);

/**
 * The note editor adapter: the Mount plus the operations an upload needs
 * against whichever editor is live. An image that is still uploading is part of
 * the document the editor owns, not of the Model, so the Commands that settle
 * an upload reach it here rather than by rebuilding the composer and losing the
 * reader's undo history and cursor.
 */
const makeNoteEditorAdapter = () => {
  const live = makeLiveSlot<NoteEditorHandle>();

  const onLiveEditor = (use: (handle: NoteEditorHandle) => void) =>
    Effect.sync(() => {
      const handle = live.get();
      if (handle !== null) use(handle);
    });

  const Mounted = NoteDraftEditorMount(
    (args) => (element) =>
      Stream.callback<NoteEditorMessage>((queue) =>
        Effect.gen(function* () {
          const publish: Publish = (message) => {
            Queue.offerUnsafe(queue, message);
          };
          const handle = yield* live.acquire(
            Effect.sync(() => createNoteEditorHandle(args, element, publish)),
            (acquired) => acquired.dispose(),
          );
          yield* Effect.try({ try: () => handle.start(), catch: failureMessage }).pipe(
            Effect.catch((message: string) =>
              Effect.sync(() => publish(FailedNoteEditor({ message }))),
            ),
          );
          return yield* Effect.never;
        }),
      ),
  );

  return {
    Mount: Mounted,
    /** Show the pasted image at once, against the token its upload carries. */
    insertPendingImage: (token: string, file: File) =>
      onLiveEditor(({ editor, uploads }) => {
        const previewUrl = URL.createObjectURL(file);
        const status = "uploading";
        uploads.set(token, { file, status, previewUrl, imageId: "" });
        editor.update(() => {
          const node = $createNoteImageNode({
            width: DEFAULT_NOTE_IMAGE_WIDTH,
            status,
            previewUrl,
            token,
          });
          $getRoot().append(node);
          node.selectNext();
        });
      }),
    resolvePendingImage: (token: string, imageId: string) =>
      onLiveEditor(({ editor, uploads }) => {
        const upload = uploads.get(token);
        if (upload === undefined) {
          // The composer was re-seeded while this was going up, and a seed has
          // no way to write an image that has no id yet.
          editor.update(() => {
            $getRoot().append($createNoteImageNode({ imageId, width: DEFAULT_NOTE_IMAGE_WIDTH }));
          });
          return;
        }
        URL.revokeObjectURL(upload.previewUrl);
        uploads.set(token, { ...upload, status: "ready", previewUrl: "", imageId });
        showUploads(editor, uploads);
      }),
    /** The preview and the file stay, which is what makes a retry possible. */
    failPendingImage: (token: string) =>
      onLiveEditor(({ editor, uploads }) => {
        const upload = uploads.get(token);
        if (upload === undefined) return;
        uploads.set(token, { ...upload, status: "failed" });
        showUploads(editor, uploads);
      }),
  };
};

export const noteEditor = makeNoteEditorAdapter();

export const NoteDraftEditor = noteEditor.Mount;
