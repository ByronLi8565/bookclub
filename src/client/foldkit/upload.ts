import { Effect, Option, Queue, Schema, Stream } from "effect";
import { Command, Subscription, type Update } from "foldkit";
import * as FoldkitFile from "foldkit/file";
import type { Html, HtmlBuilder } from "foldkit/html";
import { m } from "foldkit/message";
import { formatBytes } from "../../shared/format.ts";
import { MAX_BOOK_UPLOAD_BYTES, UPLOAD_FILE_FIELD } from "../../shared/http/uploads.ts";
import type { SourceHealth } from "../../shared/types/sourceHealth.ts";
import { inspectSource } from "../logic/sources/checkHealth.ts";
import { putCachedSource } from "../logic/groups/sourceCache.ts";
import { bookclubClient } from "../logic/net/bookclubClient.ts";
import { buttonView } from "./button.ts";
import { loadingView } from "./loading.ts";
import { tagGuard } from "./messageGuard.ts";
import { modalView } from "./modal.ts";
import { type RaisedToast, errorToast } from "./toast.ts";

const ACCEPT = ".epub,application/epub+zip,.pdf,application/pdf";

const Check = Schema.Struct({ label: Schema.String, value: Schema.String, passed: Schema.Boolean });
type Check = typeof Check.Type;

export const InspectedBook = Schema.Struct({
  title: Schema.NullOr(Schema.String),
  author: Schema.NullOr(Schema.String),
  wordCount: Schema.NullOr(Schema.Number),
  /** What was checked about the file, held only when something is amiss with it. */
  checks: Schema.Array(Check),
});
export type InspectedBook = typeof InspectedBook.Type;

export const UploadModel = Schema.Struct({
  status: Schema.Literals(["idle", "checking", "ready", "uploading", "added"]),
  file: Schema.NullOr(FoldkitFile.File),
  inspectedPercent: Schema.Number,
  inspected: Schema.NullOr(InspectedBook),
  error: Schema.NullOr(Schema.String),
  dragging: Schema.Boolean,
});
export type UploadModel = typeof UploadModel.Type;

export const initialUploadModel = (): UploadModel => ({
  status: "idle",
  file: null,
  inspectedPercent: 0,
  inspected: null,
  error: null,
  dragging: false,
});

/** The replies name their file: the reader may have picked another by the time they arrive. */
const ForFile = { file: FoldkitFile.File };

const DraggedBook = m("DraggedBook", { over: Schema.Boolean });
export const SelectedBookFile = m("SelectedBookFile", ForFile);
const AdvancedBookInspection = m("AdvancedBookInspection", { ...ForFile, percent: Schema.Number });
export const CompletedBookInspection = m("CompletedBookInspection", {
  ...ForFile,
  book: InspectedBook,
});
const FailedBookInspection = m("FailedBookInspection", { ...ForFile, message: Schema.String });
export const EditedBookField = m("EditedBookField", {
  field: Schema.Literals(["title", "author"]),
  value: Schema.String,
});
export const SubmittedBookUpload = m("SubmittedBookUpload", { groupRef: Schema.String });
export const UploadedBook = m("UploadedBook", {
  ...ForFile,
  groupRef: Schema.String,
  sourceId: Schema.String,
});
export const FailedBookUpload = m("FailedBookUpload", { ...ForFile, message: Schema.String });

const UploadMessage = Schema.Union([
  DraggedBook,
  SelectedBookFile,
  AdvancedBookInspection,
  CompletedBookInspection,
  FailedBookInspection,
  EditedBookField,
  SubmittedBookUpload,
  UploadedBook,
  FailedBookUpload,
]);
export type UploadMessage = typeof UploadMessage.Type;

export const isUploadMessage = tagGuard(UploadMessage);

const checksOf = (health: SourceHealth): readonly Check[] => {
  if (health.status !== "warn") return [];
  const { selectableText, textAnchors, rectAnchors, pageNavigation } = health.capabilities;
  const capability = (label: string, passed: boolean): Check => ({
    label,
    value: passed ? "yes" : "no",
    passed,
  });
  return [
    capability("Selectable text", selectableText),
    capability("Text anchors", textAnchors),
    capability("Position anchors", rectAnchors),
    capability("Page navigation", pageNavigation),
    ...health.warnings.map(({ message }) => ({ label: "Warning", value: message, passed: false })),
  ];
};

const inspected = async (
  file: File,
  onProgress: Parameters<typeof inspectSource>[1],
): Promise<typeof CompletedBookInspection.Type | typeof FailedBookInspection.Type> => {
  const inspection = await inspectSource(file, onProgress);
  if (!inspection.ok) return FailedBookInspection({ file, message: inspection.message });
  const { health, metadata } = inspection;
  return health.status === "error"
    ? FailedBookInspection({ file, message: health.errors.map(({ message }) => message).join(" ") })
    : CompletedBookInspection({ file, book: { ...metadata, checks: checksOf(health) } });
};

type InspectionMessage =
  | typeof AdvancedBookInspection.Type
  | typeof CompletedBookInspection.Type
  | typeof FailedBookInspection.Type;

const inspectBook = (file: File) =>
  Stream.callback<InspectionMessage>((messages) =>
    Effect.gen(function* () {
      let announced = 0;
      const settled = yield* Effect.promise(() =>
        inspected(file, (fraction) => {
          const percent = Math.round(fraction * 100);
          if (percent === announced) return;
          announced = percent;
          Queue.offerUnsafe(messages, AdvancedBookInspection({ file, percent }));
        }),
      );
      yield* Queue.offer(messages, settled);
    }),
  );

/** Browser files have no fields of their own, so any two would compare as equal. */
const CheckedFile = FoldkitFile.File.pipe(Schema.overrideToEquivalence(() => (a, b) => a === b));

/** Clearing the picker must not throw the inspected book away. */
const chooseBook = ([file]: readonly File[]): UploadMessage =>
  file === undefined ? DraggedBook({ over: false }) : SelectedBookFile({ file });

/** Only a drag that carries files is taken, so text still drags into the fields. */
const fileDrag = (
  type: string,
  toMessage: (event: DragEvent) => Option.Option<UploadMessage>,
): Stream.Stream<UploadMessage> =>
  Subscription.fromEventFilterMap<DragEvent, UploadMessage>({
    target: () => globalThis.window,
    type,
    toMessage: (event) => {
      if (event.dataTransfer?.types.includes("Files") !== true) return Option.none();
      // Left to itself the browser leaves the app to open a file dropped on it.
      event.preventDefault();
      return toMessage(event);
    },
  });

const fileDrags = Stream.mergeAll(
  [
    fileDrag("dragover", () => Option.some(DraggedBook({ over: true }))),
    fileDrag("dragleave", ({ relatedTarget }) =>
      relatedTarget === null ? Option.some(DraggedBook({ over: false })) : Option.none(),
    ),
    fileDrag("drop", ({ dataTransfer }) =>
      Option.some(chooseBook([...(dataTransfer?.files ?? [])])),
    ),
  ],
  { concurrency: "unbounded" },
);

export const makeUploadSubscriptions = <Model>(
  selectUpload: (model: Model) => UploadModel,
  isAddingBook: (model: Model) => boolean,
) =>
  Subscription.make<Model, UploadMessage>()((entry) => ({
    bookInspection: entry(
      { checking: Schema.NullOr(CheckedFile) },
      {
        modelToDependencies: (model) => {
          const { status, file } = selectUpload(model);
          return { checking: status === "checking" ? file : null };
        },
        dependenciesToStream: ({ checking }) =>
          checking === null ? Stream.empty : inspectBook(checking),
      },
    ),
    bookDrops: entry(
      { open: Schema.Boolean },
      {
        modelToDependencies: (model) => ({ open: isAddingBook(model) }),
        dependenciesToStream: ({ open }) => (open ? fileDrags : Stream.empty),
      },
    ),
  }));

const UploadBook = Command.define("UploadBook", {
  args: {
    ...ForFile,
    groupRef: Schema.String,
    title: Schema.NullOr(Schema.String),
    author: Schema.NullOr(Schema.String),
    wordCount: Schema.NullOr(Schema.Number),
  },
  messages: [UploadedBook, FailedBookUpload],
  execute: ({ groupRef, file, title, author, wordCount }) => {
    const failed = (message: string) => () => Effect.succeed(FailedBookUpload({ file, message }));
    const payload = new FormData();
    payload.append(UPLOAD_FILE_FIELD, file);
    const headers: Record<string, string> = {};
    if (title) headers["x-source-title"] = encodeURIComponent(title);
    if (author) headers["x-source-author"] = encodeURIComponent(author);
    if (wordCount !== null) headers["x-source-word-count"] = String(wordCount);
    return Effect.gen(function* () {
      const client = yield* bookclubClient;
      const { hash } = yield* client.groups.uploadBook({ params: { groupRef }, headers, payload });
      // A book that failed to cache is still uploaded; it downloads again.
      yield* Effect.ignore(Effect.tryPromise(() => putCachedSource(hash, file)));
      return UploadedBook({ groupRef, file, sourceId: hash });
    }).pipe(
      Effect.catchTag(
        "Unauthenticated",
        failed("Your session expired. Sign in again to upload this book."),
      ),
      Effect.catchTag(
        "Forbidden",
        failed("You no longer have permission to upload books to this club."),
      ),
      Effect.catchTag(
        "TooLarge",
        failed(`That book is over the ${formatBytes(MAX_BOOK_UPLOAD_BYTES)} limit.`),
      ),
      Effect.catch(failed("Couldn't upload that file. Try again.")),
    );
  },
});

export const updateUpload = (
  model: UploadModel,
  message: UploadMessage,
): Update.Return<UploadModel, UploadMessage | typeof RaisedToast.Type> => {
  switch (message._tag) {
    case "DraggedBook":
      return [model.dragging === message.over ? model : { ...model, dragging: message.over }, []];
    case "SelectedBookFile":
      return model.status === "uploading"
        ? [{ ...model, dragging: false }, []]
        : [{ ...initialUploadModel(), status: "checking", file: message.file }, []];
    case "AdvancedBookInspection":
      return message.file === model.file
        ? [{ ...model, inspectedPercent: message.percent }, []]
        : [model, []];
    case "CompletedBookInspection":
      return message.file === model.file
        ? [{ ...model, status: "ready", inspected: message.book }, []]
        : [model, []];
    case "FailedBookInspection":
      return message.file === model.file
        ? [{ ...model, status: "idle", error: message.message }, []]
        : [model, []];
    case "EditedBookField":
      return [
        {
          ...model,
          inspected: model.inspected && { ...model.inspected, [message.field]: message.value },
        },
        [],
      ];
    case "SubmittedBookUpload": {
      const { file, inspected: book } = model;
      if (file === null || book === null || model.status !== "ready") return [model, []];
      const title = book.title?.trim() || null;
      const author = book.author?.trim() || null;
      return [
        { ...model, status: "uploading", error: null },
        [
          UploadBook({
            groupRef: message.groupRef,
            file,
            title,
            author,
            wordCount: book.wordCount,
          }),
        ],
      ];
    }
    case "UploadedBook":
      return [
        message.file === model.file ? { ...initialUploadModel(), status: "added" } : model,
        [],
      ];
    case "FailedBookUpload":
      return [
        message.file === model.file ? { ...model, status: "ready", error: message.message } : model,
        [errorToast("Upload failed", message.message)],
      ];
  }
};

const uploadIcon = <Message>(h: HtmlBuilder<Message>): Html =>
  h.svg(
    [
      h.Class("upload-drop-icon"),
      h.Width("28"),
      h.Height("28"),
      h.ViewBox("0 0 16 16"),
      h.Fill("currentColor"),
      h.AriaHidden(true),
    ],
    [
      h.path(
        [
          h.D(
            "M.5 9.9a.5.5 0 0 1 .5.5v2.5a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-2.5a.5.5 0 0 1 1 0v2.5a2 2 0 0 1-2 2H2a2 2 0 0 1-2-2v-2.5a.5.5 0 0 1 .5-.5",
          ),
        ],
        [],
      ),
      h.path(
        [
          h.D(
            "M7.646 1.146a.5.5 0 0 1 .708 0l3 3a.5.5 0 0 1-.708.708L8.5 2.707V11.5a.5.5 0 0 1-1 0V2.707L5.354 4.854a.5.5 0 1 1-.708-.708z",
          ),
        ],
        [],
      ),
    ],
  );

const filePicker = <Message>(h: HtmlBuilder<Message | UploadMessage>, disabled = false): Html =>
  h.input([
    h.Class("upload-file"),
    h.Type("file"),
    h.Accept(ACCEPT),
    h.Disabled(disabled),
    h.OnFileChange(chooseBook),
  ]);

const dropView = <Message>(model: UploadModel, h: HtmlBuilder<Message | UploadMessage>): Html =>
  h.label(
    [h.Key("drop"), h.Class(model.dragging ? "upload-drop is-dragging" : "upload-drop")],
    [
      ...(model.status === "checking"
        ? [
            h.span([h.Class("upload-drop-label")], [model.file?.name ?? ""]),
            h.div(
              [
                h.Class("upload-progress"),
                h.Role("progressbar"),
                h.AriaLabel("Book checked"),
                h.AriaValuemin(0),
                h.AriaValuemax(100),
                h.AriaValuenow(model.inspectedPercent),
              ],
              [
                h.div(
                  [
                    h.Class("upload-progress-fill"),
                    h.Style({ width: `${model.inspectedPercent}%` }),
                  ],
                  [],
                ),
              ],
            ),
          ]
        : [
            uploadIcon(h),
            h.span([h.Class("upload-drop-label")], ["Choose a PDF or EPUB"]),
            model.error === null
              ? null
              : h.span([h.Class("upload-error"), h.Role("alert")], [model.error]),
          ]),
      filePicker(h),
    ],
  );

const titlePageView = <Message>(
  model: UploadModel,
  file: File,
  book: InspectedBook,
  groupRef: string,
  h: HtmlBuilder<Message | UploadMessage>,
): Html => {
  const uploading = model.status === "uploading";
  const field = (name: "author" | "title", label: string): Html => {
    const value = book[name] ?? "";
    return h.input([
      h.Class(`title-page-${name}`),
      h.Style({ "--letters": String(value.length) }),
      h.Type("text"),
      h.AriaLabel(label),
      h.Placeholder(label),
      h.Disabled(uploading),
      h.Value(value),
      h.OnInput((typed) => EditedBookField({ field: name, value: typed })),
    ]);
  };
  const about = [file.name, formatBytes(file.size)];
  if (book.checks.length === 0) about.push("highlights work");
  return h.div(
    [h.Key("title-page"), h.Class(model.dragging ? "upload-book is-dragging" : "upload-book")],
    [
      h.div(
        [h.Class("upload-book-page")],
        [
          h.div([h.Class("title-page")], [field("author", "Author"), field("title", "Title")]),
          h.p([h.Class("upload-about")], [about.join(" \u00B7 ")]),
          book.checks.length === 0
            ? null
            : h.dl(
                [h.Class("upload-checks")],
                book.checks.map(({ label, value, passed }) =>
                  h.div(
                    [h.Class(passed ? "upload-check" : "upload-check upload-check--amiss")],
                    [h.dt([], [label]), h.dd([], [`${passed ? "\u2713" : "!"} ${value}`])],
                  ),
                ),
              ),
          model.error === null
            ? null
            : h.p([h.Class("upload-error"), h.Role("alert")], [model.error]),
        ],
      ),
      h.div(
        [h.Class("page-foot")],
        [
          h.label(
            [h.Class(uploading ? "upload-other is-disabled" : "upload-other")],
            ["other file", filePicker(h, uploading)],
          ),
          buttonView<Message | UploadMessage>(
            h,
            {
              className: "page-foot-action primary-button",
              disabled: uploading,
              onClick: SubmittedBookUpload({ groupRef }),
            },
            [uploading ? "adding\u2026" : "add book"],
          ),
        ],
      ),
    ],
  );
};

/** A place to put a book's file, and then its title page. */
export const addBookView = <Message>(
  model: UploadModel,
  groupRef: string,
  h: HtmlBuilder<Message | UploadMessage>,
): Html => {
  const { file, inspected: book, status } = model;
  if (status === "added") return loadingView(h, "loading--page");
  return file === null || book === null
    ? dropView(model, h)
    : titlePageView(model, file, book, groupRef, h);
};

export const uploadView = <Message>(
  model: UploadModel,
  { groupRef, onClose }: { readonly groupRef: string; readonly onClose: Message },
  h: HtmlBuilder<Message | UploadMessage>,
): Html =>
  modalView<Message | UploadMessage>(
    { title: "add a book", className: "modal--upload", onClose },
    h,
    [addBookView(model, groupRef, h)],
  );
