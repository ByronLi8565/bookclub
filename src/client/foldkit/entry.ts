import { Runtime } from "foldkit";
import { makeBookclubApplication } from "./application.ts";
import { applyTheme } from "../logic/theme.ts";
import { registerNoteImageElement } from "../logic/notes/noteImageElement.ts";
import { registerSessionImageElement } from "../logic/net/sessionImage.ts";
import { cachedUserPrefs } from "./settings.ts";
import "../index.css";

applyTheme(cachedUserPrefs().appearance);
// Views render these tags too, so they must be defined before the first view: a
// tag rendered undefined keeps the properties written onto it, which then shadow
// the element's own accessors once it is defined.
registerNoteImageElement();
registerSessionImageElement();
Runtime.run(makeBookclubApplication(document.getElementById("root")!));
