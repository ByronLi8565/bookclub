# View signatures

These pin the client's rendered markup: each test renders the shell in some state into jsdom and
diffs it against a signature under `signatures/`. `domSignature.ts` defines what "the same" means:
tag, classes, and the attributes that change what a control is or how it is announced. A tree with
the right elements and the wrong classes is bare markup to the user, because `styles/` applies
through class names and nothing else.

A surface is reached by Model rather than by interaction, so it is named for the state it is in
(`notes-composing`, `login-code-step`). Render the _host's_ composition rather than a module alone.

When the interface changes on purpose, `RECORD_PARITY=1 bunx vitest run src/tests/parity` rewrites
every signature from what renders now. The review is the diff of `signatures/`; never reach for it to
turn a red test green.
