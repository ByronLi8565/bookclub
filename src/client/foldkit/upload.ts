import { Effect, Queue, Schema, Stream } from "effect";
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
import { inlineEditView } from "./inlineEdit.ts";
import { loadingView } from "./loading.ts";
import { tagGuard } from "./messageGuard.ts";
import { modalView } from "./modal.ts";
import { type RaisedToast, errorToast } from "./toast.ts";

const ACCEPT = ".epub,application/epub+zip,.pdf,application/pdf";

const HealthRow = Schema.Struct({
  label: Schema.String,
  value: Schema.String,
  status: Schema.Literals(["ok", "warn", "error"]),
});
type HealthRow = typeof HealthRow.Type;

export const InspectedBook = Schema.Struct({
  title: Schema.NullOr(Schema.String),
  author: Schema.NullOr(Schema.String),
  wordCount: Schema.NullOr(Schema.Number),
  cover: Schema.NullOr(Schema.String),
  readable: Schema.Boolean,
  health: Schema.Array(HealthRow),
});
export type InspectedBook = typeof InspectedBook.Type;

const BookFieldEdit = Schema.Struct({
  field: Schema.Literals(["title", "author"]),
  draft: Schema.String,
});

export const UploadModel = Schema.Struct({
  status: Schema.Literals(["idle", "checking", "ready", "uploading"]),
  file: Schema.NullOr(FoldkitFile.File),
  inspectedPercent: Schema.Number,
  inspected: Schema.NullOr(InspectedBook),
  error: Schema.NullOr(Schema.String),
  dragging: Schema.Boolean,
  editing: Schema.NullOr(BookFieldEdit),
});
export type UploadModel = typeof UploadModel.Type;

export const initialUploadModel = (): UploadModel => ({
  status: "idle",
  file: null,
  inspectedPercent: 0,
  inspected: null,
  error: null,
  dragging: false,
  editing: null,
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
export const EditedBookField = m("EditedBookField", { editing: Schema.NullOr(BookFieldEdit) });
export const CommittedBookFieldEdit = m("CommittedBookFieldEdit");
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
  CommittedBookFieldEdit,
  SubmittedBookUpload,
  UploadedBook,
  FailedBookUpload,
]);
export type UploadMessage = typeof UploadMessage.Type;

export const isUploadMessage = tagGuard(UploadMessage);

const healthRows = (health: SourceHealth): readonly HealthRow[] => {
  if (health.status === "error")
    return health.errors.map(({ message }) => ({
      label: "Problem",
      value: message,
      status: "error",
    }));
  const { selectableText, textAnchors, rectAnchors, pageNavigation } = health.capabilities;
  const capability = (label: string, has: boolean): HealthRow => ({
    label,
    value: has ? "yes" : "no",
    status: has ? "ok" : "error",
  });
  const warnings = health.status === "warn" ? health.warnings : [];
  return [
    capability("Selectable text", selectableText),
    capability("Text anchors", textAnchors),
    capability("Position anchors", rectAnchors),
    capability("Page navigation", pageNavigation),
    ...warnings.map(
      ({ message }): HealthRow => ({ label: "Warning", value: message, status: "warn" }),
    ),
  ];
};

type InspectionMessage =
  | typeof AdvancedBookInspection.Type
  | typeof CompletedBookInspection.Type
  | typeof FailedBookInspection.Type;

/** Every page or chapter is reported; only a changed percent is worth a render. */
const inspectBook = (file: File) =>
  Stream.callback<InspectionMessage>((messages) =>
    Effect.gen(function* () {
      let announced = 0;
      const inspection = yield* Effect.promise(() =>
        inspectSource(file, (fraction) => {
          const percent = Math.round(fraction * 100);
          if (percent === announced) return;
          announced = percent;
          Queue.offerUnsafe(messages, AdvancedBookInspection({ file, percent }));
        }),
      );
      yield* Queue.offer(
        messages,
        inspection.ok
          ? CompletedBookInspection({
              file,
              book: {
                ...inspection.metadata,
                readable: inspection.health.status !== "error",
                health: healthRows(inspection.health),
              },
            })
          : FailedBookInspection({ file, message: inspection.message }),
      );
    }),
  );

/** Browser files have no fields of their own, so any two would compare as equal. */
const CheckedFile = FoldkitFile.File.pipe(Schema.overrideToEquivalence(() => (a, b) => a === b));

export const makeUploadSubscriptions = <Model>(selectUpload: (model: Model) => UploadModel) =>
  Subscription.make<Model, InspectionMessage>()((entry) => ({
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
  }));

/** The reader opens the book straight after uploading it, so the bytes go into the
 *  source cache rather than being fetched back down again. */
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
      return [{ ...model, dragging: message.over }, []];
    case "SelectedBookFile":
      return model.status === "uploading"
        ? [model, []]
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
      return [{ ...model, editing: message.editing }, []];
    case "CommittedBookFieldEdit": {
      const { inspected, editing } = model;
      if (inspected === null || editing === null) return [model, []];
      const value = editing.draft.trim() || null;
      return [{ ...model, editing: null, inspected: { ...inspected, [editing.field]: value } }, []];
    }
    case "SubmittedBookUpload": {
      const { file, inspected } = model;
      if (file === null || !inspected?.readable || model.status !== "ready") return [model, []];
      const { title, author, wordCount } = inspected;
      return [
        { ...model, status: "uploading" },
        [UploadBook({ groupRef: message.groupRef, file, title, author, wordCount })],
      ];
    }
    case "UploadedBook":
      return [message.file === model.file ? initialUploadModel() : model, []];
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

/** Clearing the picker must not throw the inspected book away. */
const chooseBook = ([file]: readonly File[]): UploadMessage =>
  file === undefined ? DraggedBook({ over: false }) : SelectedBookFile({ file });

export const uploadView = <Message>(
  model: UploadModel,
  { groupRef, onClose }: { readonly groupRef: string; readonly onClose: Message },
  h: HtmlBuilder<Message | UploadMessage>,
): Html => {
  const { file, inspected: book, editing } = model;

  const infoRow = (label: string, value: string | Html, status?: HealthRow["status"]): Html =>
    h.div(
      [h.Class("upload-info-row")],
      [
        h.dt([], [label]),
        h.dd(status === undefined ? [] : [h.Class(`upload-status--${status}`)], [value]),
      ],
    );

  const editableRow = (
    label: string,
    field: "title" | "author",
    value: string,
    placeholder: string,
  ): Html =>
    infoRow(
      label,
      editing?.field === field
        ? inlineEditView<Message | UploadMessage>(h, {
            className: "upload-info-edit",
            label: field,
            value: editing.draft,
            attributes: [h.Placeholder(placeholder)],
            onInput: (draft) => EditedBookField({ editing: { field, draft } }),
            onCommit: CommittedBookFieldEdit(),
            onCancel: EditedBookField({ editing: null }),
          })
        : h.span(
            [
              h.Title(`Double-click to edit ${field}`),
              h.OnDoubleClick(EditedBookField({ editing: { field, draft: value } })),
            ],
            [value || placeholder],
          ),
    );

  return modalView<Message | UploadMessage>(
    { title: "add a book", className: "modal--upload", onClose },
    h,
    [
      h.div(
        [h.Class("modal-body upload-body")],
        [
          h.label(
            [
              h.Class(model.dragging ? "upload-drop is-dragging" : "upload-drop"),
              h.OnDragOver(DraggedBook({ over: true })),
              h.OnDragLeave(DraggedBook({ over: false })),
              h.OnDropFiles(chooseBook),
            ],
            [
              book !== null && book.cover !== null
                ? h.img([h.Class("upload-cover"), h.Src(book.cover), h.Alt("")])
                : uploadIcon(h),
              h.span(
                [h.Class("upload-drop-label")],
                [book === null || file === null ? "attach book here" : file.name],
              ),
              h.span([h.Class("upload-drop-hint")], ["supported filetypes: pdf, epub"]),
              h.input([
                h.Type("file"),
                h.Accept(ACCEPT),
                h.Disabled(model.status === "checking" || model.status === "uploading"),
                h.Hidden(true),
                h.OnFileChange(chooseBook),
              ]),
            ],
          ),
          model.error === null ? null : h.p([h.Class("upload-error")], [model.error]),
          model.status === "checking"
            ? h.div(
                [h.Class("upload-checking")],
                [
                  loadingView(h, "loading--inline"),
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
                  h.span([], ["checking whether highlights will work…"]),
                ],
              )
            : null,
          book === null || file === null
            ? null
            : h.div(
                [h.Class("upload-info")],
                [
                  h.h2([h.Class("upload-info-head")], ["upload info"]),
                  h.dl(
                    [h.Class("upload-info-table")],
                    [
                      editableRow("Title", "title", book.title ?? "", "untitled"),
                      editableRow("Author", "author", book.author ?? "", "unknown"),
                      book.wordCount === null
                        ? null
                        : infoRow("Words", book.wordCount.toLocaleString()),
                      infoRow("Size", formatBytes(file.size)),
                      ...book.health.map(({ label, value, status }) =>
                        infoRow(label, value, status),
                      ),
                    ],
                  ),
                ],
              ),
          h.div(
            [h.Class("upload-actions")],
            [
              h.button(
                [
                  h.Type("button"),
                  h.Class("primary upload-submit"),
                  h.Disabled(!book?.readable || model.status !== "ready"),
                  h.OnClick(SubmittedBookUpload({ groupRef })),
                  h.Title("Upload book"),
                ],
                [model.status === "uploading" ? "uploading…" : "upload"],
              ),
            ],
          ),
        ],
      ),
    ],
  );
};
