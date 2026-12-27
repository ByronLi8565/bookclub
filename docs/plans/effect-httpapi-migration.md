# Effect HttpApi and Foldkit architecture

Effect `4.0.0-rc.108`, Foldkit `0.145.0`, and `@foldkit/vite-plugin` `0.13.1` are pinned to exact
versions together on purpose: that Foldkit release requires that Effect, and neither is stable yet.
Bump them in a change of their own, behind the full gate.

## Open items

- No live-worker test opens a NoteAgent WebSocket from a native origin. undici refuses to construct
  a status-101 `Response`, so the pass-through branch of `nativeCors` is proven only at middleware
  level.
- The dropdown menus (`radioMenuView` and the reader's book and bookmark menus) have no Up/Down
  roving focus, and the modal pager has no Left/Right paging.
- A downloaded backup is always named `notes.bookclub`: `PrepareGroupBackup` never reads the
  `<slug>-<timestamp>` filename the server sends in `Content-Disposition`.
- No iOS or Android build, nor an installed PWA, is recorded as tested with the Foldkit client.

## Architectural intent

The shared HTTP contract is a deep module. Its interface exposes each user-meaningful operation
once; its implementation supplies decoding, encoding, documented failure modes, generated client
types, OpenAPI metadata, and handler compatibility. This gives callers leverage and keeps transport
knowledge local.

The seams are:

```text
Cloudflare Worker fetch ── HttpRouter.toWebHandler
├── native CORS middleware
├── structured HTTP paths ── HttpApi contract routes
│   ├── authentication middleware
│   ├── admin middleware
│   ├── Account Profile handlers
│   ├── Group Control Plane handlers
│   └── Group Data Plane handlers
├── /agents/note-agent/* ── authenticated agents SDK adapter
├── other agents SDK paths ── routeAgentRequest
└── everything else ── ASSETS adapter with hashed-asset 404 protection

Foldkit application ── generated HttpApi client
├── web ── same-origin FetchHttpClient with cookies
├── native ── deployed origin plus bearer token
├── Commands ── finite HTTP, persistence, and platform effects
├── Subscriptions ── browser events derived from Model requirements
├── Managed Resources ── NoteAgent and other long-lived handles
└── Mounts ── Lexical, epub.js, PDF.js, and imperative DOM ownership
```

Do not create repository interfaces around Durable Object or R2 bindings before two adapters
actually exist. Provide the concrete Cloudflare environment through one request-scoped Effect
context module. Existing Durable Object methods remain the interface exercised by handlers
and tests.

The router is ordered so typed HttpApi routes and the authenticated NoteAgent routes win before the
generic Agents SDK and asset fallbacks. Do not add another dispatcher around it.

## Contract rules

### Request and success schemas

- Every payload, path, query, and header value is decoded before a handler runs.
- Transport types are schemas in the owning shared domain module.
- Preserve current HTTP methods, paths, success statuses, content types, and JSON envelope shapes
  unless a separately reviewed change intentionally breaks compatibility.
- Use `HttpApiSchema.NoContent` or an explicitly annotated empty schema for 204 responses.
- Use `HttpApiSchema.asUint8Array` for buffered binary bodies and
  `HttpApiSchema.StreamUint8Array` for R2-backed downloads when streaming is supported by workerd.
- Use `HttpApiBuilder.handleRaw` only to preserve a streaming response or response behavior the
  contract cannot encode, such as a dynamic content type or download filename. Record every
  exception here and test its bytes, status, and headers because it bypasses success encoding.
- Raw escape hatches exist only where the wire requires them: R2/Agents streaming, dynamic
  image/source content types, backup filename and headers, duplicate cookies, and WebSocket
  pass-through. Their compatibility checks cover exact bytes, statuses, headers, native CORS, and
  the JSON-vs-text error boundary.
- Uploads are multipart-stream payloads. The caller sends the file as the `UPLOAD_FILE_FIELD` part
  and must not set `Content-Type` itself, because the browser has to generate the boundary.
- Do not reproduce SimpleWebAuthn's large vendor-owned credential schemas. Decode the small
  Bookclub envelope (`response` and optional `label`), then let the installed verifier validate the
  credential at one typed adapter seam.
- `POST /auth/start` declares both successes: production 204 and development 200 with its session
  payload and cookie.
- Keep `rotate=1` as the invite-link query contract; do not normalize it to a new boolean wire form.
- Name `/groups/:groupId` path parameters `groupRef` in declarations and handlers where they carry
  the public `slug-publicId` reference. Preserve the URL itself and use internal `groupId` only
  after resolution.

### Expected failures

- Define shared expected failures with `Schema.TaggedError` and `HttpApiSchema.status` in
  `src/shared/http/errors.ts`. There is one wire-code vocabulary: the tagged classes carry codes
  from the `src/shared/types/errors.ts` union. Do not let a second, drifting list of literal error
  strings appear alongside it.
- Declare each possible expected failure in the endpoint's `error` list.
- Yield tagged failures directly from handlers and Effect helpers. Use `Effect.catchTag` or
  `Effect.catchTags` only
  when a module genuinely recovers or translates a lower-level failure.
- Preserve the existing `error` and optional `reason` JSON fields for installed native clients. The
  generated client decodes the typed failure from the added `_tag`.
- HttpApi's own built-in failures are re-encoded to that same envelope: `errorEnvelope` in
  `src/server/http/live.ts` maps decode failures, unmatched routes, and defects onto
  `{ error, reason? }`, none of which HttpApi gives an `error` field.
- Clients map literal codes such as `invalid_email` to user-visible copy, so choose an endpoint's
  decode-failure code deliberately. A field names its own failure through
  `src/shared/http/fields.ts`; anything else falls back to `decodeError` in `live.ts`.
- Use the nine status-tagged classes: `BadRequest`, `Unauthenticated`, `Forbidden`, `NotFound`,
  `Conflict`, `TooLarge`, `RateLimited`, `InternalError`, and `ServiceUnavailable`. This keeps
  failures matchable in Effect without creating a class for every wire string or accepting an
  arbitrary numeric status.
- Map rejected Durable Object, R2, email, asset, and Agents SDK calls to a typed infrastructure
  failure where each call crosses its I/O boundary. Log the cause there and expose only the shared
  `InternalError`. The router's defect handler is a last resort, not the normal error-mapping seam.

### Parse at I/O boundaries

- Treat HTTP payloads, parameters, queries, headers, cookies, and environment configuration as
  unknown input. Parse them once with Schema at the HttpApi or configuration boundary.
- Put normalization, refinement, branding, and cross-field structure checks in that parse. Handlers
  and domain functions accept the parsed type and must not repeat `typeof`, shape, length, or format
  checks.
- Durable Object, R2, email, and Agents SDK calls are I/O boundaries. Convert rejection/exception
  channels to typed Effect failures where each call enters the application. Translate a remote
  result union once at that same seam.
- Stateful facts are not input validation. Membership, authorization, existence, uniqueness, and
  current-version checks remain in the module that owns that state.
- Parse structural values again when they re-enter from Durable Objects, R2, email providers, or
  persisted archives. Opaque platform values such as an R2 body stream stay opaque; check only the
  metadata the application consumes.

### Cloudflare environment

- Provide the current `Env` as the request-scoped `CloudflareEnv` service to the generated web handler.
- Provide `ExecutionContext` separately only for handlers that need `waitUntil`.
- Do not construct a global runtime that captures one request's `Env`.
- The adapter must work under `@cloudflare/vite-plugin`, `wrangler dev`, and deployed workerd.
- Create the web handler and reusable Layers once at module scope; supply request-specific context
  for every invocation.

### Authentication and authorization

- Authentication middleware accepts the existing web session cookie or native bearer token and
  provides `CurrentIdentity`.
- Query-string session tokens remain supported only by the NoteAgent WebSocket gate; structured
  HTTP routes must not accept them.
- Public authentication endpoints do not require the middleware.
- Protected `/me`, `/users`, and `/groups` operations declare authentication at the group or
  endpoint level.
- Protected endpoints authenticate before payload decoding, so a malformed request without valid
  credentials returns 401.
- Group Data Plane authorization continues to consult the current Group Control Plane role. Do not
  authorize from note presence or another projection.
- Admin middleware preserves both authorization modes: `ADMIN_API_TOKEN` bearer access and
  `ADMIN_EMAIL` session access. Admin routes are the documented exception to the 401 precedence
  above: every current failure mode — absent credentials, wrong bearer token, non-admin session,
  unset `ADMIN_EMAIL` — returns **403 `forbidden`**, never 401. `scripts/predeploy-backup.ts`
  depends on this, so the middleware's failure must be declared as `Forbidden`.
- Session and passkey challenge cookies use Effect HTTP cookie helpers or pre-response handlers,
  including the two `Set-Cookie` headers emitted by passkey login verification.

### Native CORS

Preserve the exact native-origin policy for `capacitor://localhost`, `https://localhost`, and
`http://localhost`. Allowed native responses include the origin and `Vary: Origin`; allowed
preflight requests return 204 with the current method/header/max-age policy. Web requests remain
same-origin and must not receive permissive credential headers. The built-in `HttpRouter.cors`
answers every OPTIONS request, whereas Bookclub short-circuits only allowed native origins, so
`src/server/http/nativeCors.ts` is a small predicate middleware instead.

Two details the middleware must preserve:

- The middleware wraps every path, including `/agents/note-agent/*`. A native WebSocket upgrade from
  `capacitor://localhost` produces a 101 response whose headers are immutable in workerd, so the
  middleware must pass responses carrying a `webSocket` or a 101 status through untouched rather
  than mutating them.
- `Vary` is appended, not set. Any response that already carries a `Vary` must keep its existing
  value alongside `Origin`.

### Generated client adapter

- Generate the client from `BookclubHttp` with `HttpApiClient.make`.
- The adapter selects the empty same-origin base URL for web and
  `https://bookclub.byron.land` for native.
- The native adapter loads the Capacitor preference token and adds `Authorization: Bearer` before
  a request. Session responses continue storing or clearing that token.
- Keep the adapter Effect-native. Foldkit Commands yield the generated client Effect and translate
  declared transport failures once into domain Messages.
- Use `responseMode: "response-only"` or `"decoded-and-response"` for the few operations whose
  callers need dynamic response headers. Direct image `src` URLs and NoteAgent WebSocket URLs stay
  manual.

### Foldkit client rules

- The top-level Model contains serializable product state, not live engines, DOM nodes, open files,
  sockets, fibers, or callbacks. Opaque handles belong in Mounts, Managed Resources, or Layers.
- Messages describe user or external facts. Commands describe finite effects and return Messages;
  expected failures also return domain Messages rather than disappearing through `Effect.ignore`.
- Use a Submodel when a child owns meaningful state and behavior. Do not create one Submodel per
  component.
- Use Mounts for DOM-bound libraries. Construct the handle inside `Effect.acquireRelease`, register
  cleanup immediately, and publish only domain events back into the Message loop.
- `Mount.define` emits exactly one Message. Any Mount reporting ongoing state — location, page
  rendered, selection, load failure — must use `Mount.defineStream` with `Stream.callback` and
  `Queue.offerUnsafe`. A Mount built on `define` that publishes repeatedly silently delivers only
  its first event.
- Lexical uses the core `lexical` package. The editor state remains inside the
  editor; the Model carries the note draft/domain representation the application consumes.
- epub.js and PDF.js keep their parsing, pagination, anchoring, search, and rendering
  helpers where those helpers are renderer-independent. Mount adapters own live Book, Rendition,
  PDF document, page render tasks, canvases, and listeners.
- NoteAgent uses `AgentClient` from `agents/client` as a Managed Resource keyed by the authenticated
  group and session mode. Register close as a scope finalizer before awaiting the identity handshake.
- A Managed Resource can only push Messages through `onAcquired`, `onReleased`, and
  `onAcquireError`. Ongoing callbacks — presence, connection state, note updates, rejected
  operations — must flow through a resource-owned queue drained by a Subscription. Gate that
  Subscription on the _connection identity_ (null until acquired, changing with the resource key),
  never on a boolean derived from the requirements: a boolean gate starts the stream before
  acquisition, never restarts, and silently loses every event.
- IndexedDB and Capacitor Preferences are Effects invoked by Commands or provided services. Parse
  persisted unknown values once on read with the existing Schemas.
- Foldkit owns routing. Preserve the public URLs `/` and `/clubs/:groupRef`.
- Every runtime container has a stable unique `id`. Production is one page-owning runtime; only
  tests embed one.
- **One Message per input.** A Message carrying a sibling field reads that field from the model its
  handler closed over, and writes a stale value back over it on the next edit.
- **A view may not wrap a page in an extra element.** `.app`/`.home` and the reader's split both
  size through direct-child relationships, so a wrapper silently collapses the layout. Overlays go
  in as siblings.
- A `groupRef` is `slug-publicId`, never a bare `publicId`: the server resolves it by taking the
  segment after the last `-`. Build one with `groupUrlName(group)`.
- Model/update, Command, Mount, and Managed Resource checks live in `src/tests/foldkit/` and run
  under `bun run test:unit`; user-meaningful scenarios are the browser journeys in `e2e/browser/`.

#### Runtime constraints proven while building the adapters

These were established by working adapters and tests, not by reading documentation. They contradict
some of the looser wording above; where they conflict, these win.

- **Mount args are Schema-only and captured at insert.** There is no channel for callbacks, `File`
  values, or Effect services — a Mount factory's requirement channel is `never`, so it cannot pull
  from a provided service. Injectable collaborators (source-byte loaders, library constructors,
  retry schedules) are closed over when the adapter is constructed. A Managed Resource's `acquire`
  is likewise `Scope`-only.
- **Changing what a Mount owns is a new element key, not changed args.** Source, layout, and zoom
  identity belong in the view's element key. This is as load-bearing as the runtime container `id`,
  and reader byte loading (`sourceId -> ArrayBuffer`) becomes an explicit environment dependency
  rather than a `File` in the Model.
- **Release is deterministic but not ordered before the next acquire.** Finalizers run on a forked
  interrupt and the DOM layer creates the replacement before destroying the old node, so a previous
  scope's release can land _after_ the next acquire. Any adapter holding a "current" reference needs
  an identity guard in the release closure; state confined to each `acquire` closure avoids the
  problem entirely and is preferred.
- **Effect interruption does not cancel an in-flight library promise.** A Mount awaiting epub.js or
  PDF.js must check a released flag and dispose of the handle when the promise finally resolves, or
  a fast source switch leaks a document and its worker.
- **A custom element is `display: inline` until told otherwise.** The widget replacing a decorator
  node must set its own `display: block`: with an inline host, `position: relative` does not
  establish the containing block its absolutely positioned chrome measures against, so the handle
  and the remove button land against a distant ancestor — off-screen, unhittable, and invisible to
  a test that only checks that the element exists.
- **jsdom has no `setPointerCapture`.** A drag implemented with pointer capture must treat it as
  optional or every jsdom test of the widget throws; the drag still tracks correctly over the
  handle without it, and the browser suite covers the captured path.
- **Resolving a Lexical node from a DOM node needs the editor active.**
  `$getNearestNodeFromDOMNode` inside `editor.getEditorState().read(...)` silently finds nothing;
  `editor.read(...)` (or `editor.update(...)`) is what makes it work.

- **epub.js reads `this` inside `display`.** Holding `rendition.display` in a local, as a Mount
  adapter naturally does, makes every call throw `undefined is not an object (evaluating
'this.displaying')` — and the adapter's own fallback loop reports that as "no displayable section
  found in epub". Bind it. jsdom fakes never caught this; the first real browser render did.
- **Playwright's WebKit build cannot store a `Blob` or `File` in IndexedDB** (`UnknownError: Error
preparing Blob/File data to be stored in object store`). Browser journeys on the
  Safari projects therefore cannot rely on the production source cache.
- **A Foldkit reader needs real height before either library will paginate.** `.reader-surface` is
  `height: 100%`, so the reader's own shell has to be the flex column that gives it that height;
  without it epub.js resolves no displayable section and the failure looks like a corrupt book.

- **The unit tests run on Node plus jsdom, which cannot render.** epub.js never settles `display()`
  (the srcdoc iframe never finishes loading and jsdom `Range` has no `getBoundingClientRect`), and
  there is no canvas backend for PDF.js rasterization. Parsing, lifecycle, cancellation, teardown,
  and DOM-free search are testable there; displayed content, real CFI/geometry reads, selection,
  spread relayout, and pagination measurement are browser-only and stay in the Playwright gate.

#### Rendering a Foldkit runtime under jsdom

Three properties of `Runtime.embed` cost an afternoon to find because each one fails by rendering
nothing at all — no exception, no crash report, an untouched container. Any test that renders a view
must respect all three:

- **The container must carry an `id`.** An id-less container is never replaced and nothing mounts.
  `makeBookclubApplication` already sets `container.id = FOLDKIT_RUNTIME_ID`, so production is
  unaffected, but a test that builds a bare `document.createElement("div")` renders nothing.
- **`embed` replaces the container rather than filling it.** The rendered root lands in
  `document.body` and the original container is left detached, so assertions must read the document.
  Reading `container.innerHTML` always returns `""` and looks exactly like a render failure.
- **`dispose()` tears the rendered tree back down.** Capture the DOM before disposing, or assert
  before it runs. Disposing first also returns an empty document.

`src/tests/parity/render.ts` is the worked example.
